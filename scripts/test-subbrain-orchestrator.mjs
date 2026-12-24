// Offline verification for Phase 6 (Multi-Subbrain Orchestrator & Final Composite Scenario).
// Zero network access; isolated temp dataDir & heavyLockPath.
import assert from 'node:assert/strict';
import {currentDelegateRefs} from './subbrain-test-refs.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStellarLiteApp } from '../core/app.js';
import { loadExcelJs } from '../tools/office/index.js';
import { validatePlanSpec } from '../core/brain/subbrains/orchestrator.js';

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
const textbookPdf = buildSyntheticPdf([
  { lines: ['第1章 原子结构', '掌握能级与轨道概念。', '1'] },
  { lines: ['1.2 量子数', '四个量子数决定了电子状态。', '2'] },
  { lines: ['第2章 配合物基础', '配位键与稳定常数重点。', '3'] },
  { lines: ['第3章 化学平衡', '重点掌握缓冲溶液计算与滴定曲线。', '4'] },
]);

async function buildScheduleXlsx() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('课程安排');
  ws.addRow(['日期', '时段', '课程', '复习学时(小时)']);
  ws.addRow(['2026-12-23', '上午', '第1章 原子结构', 2]);
  ws.addRow(['2026-12-23', '上午', '第2章 配合物基础', 2]); // intentional slot conflict!
  ws.addRow(['2026-12-24', '下午', '第3章 化学平衡', 3]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const scheduleXlsx = await buildScheduleXlsx();

function makeApp(label, extraSubbrains = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `p6-${label}-`));
  const lockPath = path.join(dir, 'heavy.lock');
  const app = createStellarLiteApp({ dataDir: dir });
  const cfg = app.getConfig();
  const id = '1000000001';
  Object.assign(cfg, {
    characterId: 'vela',
    ownerQQ: id,
    qq: { ...cfg.qq, enabled: true, debounceMs: 0, autoTextHelper: true, textHelperReview: false },
    snowluma: { enabled: true },
    media: { ...cfg.media, resources: { heavyLockPath: lockPath } },
    subbrains: {
      enabled: true, doc: true, table: true, video: true, search: true, orchestrator: true,
      allowModelDocBody: false, allowModelTableBody: false, allowModelOrchestratorSynthesis: false,
      ...extraSubbrains,
    },
  });
  return { app, dir, id, key: 'private:' + id, cfg, lockPath };
}

function cleanupApp(ctx) {
  try { ctx.app.stop(); } catch {}
  try { fs.rmSync(ctx.dir, { recursive: true, force: true }); } catch {}
}

function makeFrame(id, mid, text) {
  return JSON.stringify({
    post_type: 'message',
    message_type: 'private',
    self_id: 900000002,
    user_id: Number(id),
    message_id: mid,
    sender: { nickname: 'owner' },
    message: [{ type: 'text', data: { text } }],
  });
}

let passed = 0;
async function run(name, fn) {
  await fn();
  passed += 1;
  console.log(`[PASS] ${name}`);
}

// O1: Final Acceptance Scenario — synthetic textbook PDF + schedule XLSX, delayed leg, mid-flight chat, single acceptance & single unified delivery
await run('O1 final acceptance: PDF + schedule XLSX -> 3-day plan with conflicts and page citations', async () => {
  const ctx = makeApp('o1');
  try {
    const sent = [];
    ctx.app.onebot.sendPrivateMsg = async (_uid, segs) => { sent.push(segs.map((s) => s.data?.text || '').join('')); return { message_id: sent.length }; };
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'textbook.pdf'), textbookPdf);
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'schedule.xlsx'), scheduleXlsx);

    // Delay doc leg while table finishes first
    let releaseDoc;
    const docGate = new Promise((r) => { releaseDoc = r; });
    const origDocRun = ctx.app.subbrains.docSubbrain.runDocTask;
    ctx.app.subbrains.docSubbrain.runDocTask = async (args) => { await docGate; return await origDocRun(args); };

    ctx.app.llmClient.chat = async (req) => {
      const dp = (req.tools || []).find((t) => t.function?.name === 'delegate_plan');
      const last = String(req.messages.at(-1)?.content || '');
      if (dp && last.includes('三天复习计划')) {
        const refs = currentDelegateRefs(req);
        const docRef = refs.find((r) => ctx.app.subbrains.materialRegistry.getRecordMeta(r, { roleKey: 'role:vela', sessionKey: ctx.key, ownerId: ctx.id })?.kind === 'doc') || refs[0];
        const tblRef = refs.find((r) => r !== docRef) || refs[0];
        return {
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{
              id: 'tc_plan',
              type: 'function',
              function: {
                name: 'delegate_plan',
                arguments: JSON.stringify({
                  goal: '对照课程安排和教材做三天复习计划，标出冲突和对应页码',
                  steps: [
                    { stepId: 'read_doc', kind: 'doc', targetRefs: [docRef], focus: '章节与页码' },
                    { stepId: 'read_tbl', kind: 'table', targetRefs: [tblRef], focus: '时段冲突' },
                  ],
                }),
              },
            }],
          },
          model: 'mock',
          usage: {},
        };
      }
      return { message: { role: 'assistant', content: 'CHAT_ALIVE_O1' }, model: 'mock', usage: {} };
    };

    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 'o1-m1', '对照 schedule.xlsx 和 textbook.pdf 做三天复习计划，标出冲突和对应页码'));
    assert.equal(sent.filter((s) => s.includes('综合任务 #1 已接单')).length, 1, 'EXACTLY ONE parent acceptance');

    // Insert ordinary chat while doc step is still parked!
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 'o1-chat', '你在吗'));
    assert.ok(sent.includes('CHAT_ALIVE_O1'), 'ordinary chat replies immediately during composite task');

    // Wait until fast table leg finishes while doc leg stays parked, then verify progress
    await waitFor(async () => {
      await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'o1-prog-' + sent.length, plain: '副脑进度' });
      return sent.at(-1)?.includes('read_tbl:done');
    }, 'table leg done while doc parked');
    assert.match(sent.at(-1), /#1（综合）/);
    assert.match(sent.at(-1), /read_doc:running/);
    assert.match(sent.at(-1), /read_tbl:done/);

    releaseDoc();
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #1（综合任务）')), 'unified plan delivery');
    assert.equal(sent.filter((s) => s.includes('副脑结果 #1')).length, 1, 'single unified delivery');
    assert.equal(sent.filter((s) => s.includes('（文档）已接单') || s.includes('（表格）已接单')).length, 0, 'ZERO per-child QQ spam');

    const finalOut = sent.find((s) => s.includes('副脑结果 #1（综合任务）'));
    assert.ok(finalOut.includes('【交叉冲突提示】') && finalOut.includes('2026-12-23 上午'), 'schedule conflict cited');
    assert.ok(finalOut.includes('[课程安排!2]') && finalOut.includes('[课程安排!3]'), 'table sheet!row anchors cited');
    assert.ok(finalOut.includes('教材 [第 1–2 页]') && finalOut.includes('教材 [第 4–4 页]'), 'cross-mapped PDF page ranges cited');

    // O2: Follow-up on #1 reuses child results with ZERO re-parsing!
    const docParsesBefore = ctx.app.subbrains.status().docParseCount;
    const tblParsesBefore = ctx.app.subbrains.status().tableParseCount;
    await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'o1-fu', plain: '副脑追问 #1 再精简一下每天安排' });
    assert.ok(sent.at(-1).includes('已直接复用已完成子步骤缓存结果'));
    assert.equal(ctx.app.subbrains.status().docParseCount, docParsesBefore);
    assert.equal(ctx.app.subbrains.status().tableParseCount, tblParsesBefore);
  } finally { cleanupApp(ctx); }
});

// O3: Partial failure & dependency cascade (never fabricates failed dep!)
await run('O3 partial failure delivers reliable part and skips dependent step', async () => {
  const ctx = makeApp('o3');
  try {
    const sent = [];
    ctx.app.onebot.sendPrivateMsg = async (_uid, segs) => { sent.push(segs.map((s) => s.data?.text || '').join('')); return { message_id: sent.length }; };
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'ok.pdf'), textbookPdf);
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'bad.csv'), '名称,值\n"unterminated', 'utf8'); // bad CSV triggers parse failure!

    const offer = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'o3', plain: '对照 bad.csv 和 ok.pdf 做综合复习计划' });
    const docRef = offer.candidateSummary.find((c) => c.kind === 'doc').ref;
    const tblRef = offer.candidateSummary.find((c) => c.kind === 'table').ref;
    await offer.startPlan({
      goal: '部分失败测试',
      steps: [
        { stepId: 's_doc', kind: 'doc', targetRefs: [docRef] },
        { stepId: 's_tbl', kind: 'table', targetRefs: [tblRef] },
        { stepId: 's_dep', kind: 'text', dependsOn: ['s_tbl'], focus: '依赖表格写结论' },
      ],
    });
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #1（综合任务）')), 'o3 delivered');
    const out = sent.find((s) => s.includes('副脑结果 #1（综合任务）'));
    assert.ok(out.includes('步骤 s_doc（doc · 已完成）') && out.includes('第1章原子结构'), 'succeeded step preserved');
    assert.ok(out.includes('步骤 s_tbl（table）：') && out.includes('步骤 s_dep（text）：前置依赖失败，已跳过'), 'failed & skipped explicitly reported');
  } finally { cleanupApp(ctx); }
});

// O4: Validation counterexamples (>3 steps, cycle, forbidden ref, recursive kind, missing file)
await run('O4 plan validation rejects >3 steps, cycles, unauthorized refs, recursion, missing file', async () => {
  assert.equal(validatePlanSpec({
    goal: 'too many',
    steps: [
      { stepId: 'a', kind: 'doc' }, { stepId: 'b', kind: 'doc' },
      { stepId: 'c', kind: 'doc' }, { stepId: 'd', kind: 'doc' },
    ],
  }, { allowedKinds: ['doc'], candidateRefs: [] }).code, 'plan_too_large');

  assert.equal(validatePlanSpec({
    goal: 'cycle',
    steps: [
      { stepId: 'a', kind: 'doc', dependsOn: ['b'] },
      { stepId: 'b', kind: 'table', dependsOn: ['a'] },
    ],
  }, { allowedKinds: ['doc', 'table'], candidateRefs: [] }).code, 'plan_cycle_detected');

  assert.equal(validatePlanSpec({
    goal: 'recurse',
    steps: [{ stepId: 'a', kind: 'delegate_plan' }],
  }, { allowedKinds: ['doc'], candidateRefs: [] }).code, 'plan_forbidden_kind');

  assert.equal(validatePlanSpec({
    goal: 'bad ref',
    steps: [{ stepId: 'a', kind: 'doc', targetRefs: ['mat:fake'] }],
  }, { allowedKinds: ['doc'], candidateRefs: ['cab:real'] }).code, 'plan_forbidden_ref');

  const ctx = makeApp('o4');
  try {
    const sent = [];
    ctx.app.onebot.sendPrivateMsg = async (_uid, segs) => { sent.push(segs.map((s) => s.data?.text || '').join('')); return { message_id: sent.length }; };
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'schedule.xlsx'), scheduleXlsx);
    const missOffer = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'o4-m', plain: '对照 schedule.xlsx 和 missing.pdf 做复习计划' });
    const mr = await missOffer.startPlan({ goal: 'x', steps: [{ stepId: 's1', kind: 'table' }] });
    assert.equal(mr.accepted, false);
    assert.deepEqual(mr.missing, ['missing.pdf']);
  } finally { cleanupApp(ctx); }
});

// O5: Parent cancel propagation, synthesis-only permission block, budget fallback, synthesis timeout fallback, duplicate guard
await run('O5 parent cancel propagation, budget shortfall fallback, synth timeout fallback, dedupe', async () => {
  const ctx = makeApp('o5', { allowModelOrchestratorSynthesis: true, synthTimeoutMs: 60 });
  try {
    const sent = [];
    ctx.app.onebot.sendPrivateMsg = async (_uid, segs) => { sent.push(segs.map((s) => s.data?.text || '').join('')); return { message_id: sent.length }; };
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 't.pdf'), textbookPdf);
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 's.xlsx'), scheduleXlsx);

    // 0. Synthesis-only (doc=false, table=false) MUST NOT invoke synthesis model!
    let synthModelCalls = 0;
    ctx.app.llmClient.chat = async ({ messages, signal }) => {
      const sys = String(messages?.[0]?.content || '');
      if (sys.includes('复合任务汇总器')) {
        synthModelCalls += 1;
        await sleep(300);
        if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        return { message: { content: 'SHOULD_TIMEOUT' } };
      }
      return { message: { content: 'SUBSTEP_OK [第 1 页]' }, model: 'mock', usage: {} };
    };
    const o0 = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'o5-perm', plain: '对照 s.xlsx 和 t.pdf 做复习计划' });
    const docRef = o0.candidateSummary.find((c) => c.kind === 'doc').ref;
    const tblRef = o0.candidateSummary.find((c) => c.kind === 'table').ref;
    await o0.startPlan({ goal: '仅汇总许可不绕过正文权限', steps: [{ stepId: 'd', kind: 'doc', targetRefs: [docRef] }, { stepId: 't', kind: 'table', targetRefs: [tblRef] }] });
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #1（综合任务）')), 'synth-only permission fallback');
    assert.equal(synthModelCalls, 0, 'synthesis-only MUST NOT call synthesis model when source body permissions are false');
    assert.ok(sent.find((s) => s.includes('副脑结果 #1')).includes('仅开启汇总许可不会绕过来源正文权限'));

    // 1. With explicit source body permissions enabled, timeout in model synthesis -> deterministic fallback delivered ONCE
    ctx.cfg.subbrains.allowModelDocBody = true;
    ctx.cfg.subbrains.allowModelTableBody = true;
    const o1 = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'o5-to', plain: '对照 s.xlsx 和 t.pdf 做复习计划' });
    const r1 = await o1.startPlan({ goal: '超时回退', steps: [{ stepId: 'd', kind: 'doc', targetRefs: [docRef] }, { stepId: 't', kind: 'table', targetRefs: [tblRef] }] });
    const dup = await o1.startPlan({ goal: '超时回退', steps: [{ stepId: 'd', kind: 'doc', targetRefs: [docRef] }] });
    assert.equal(dup.duplicate, true, 'duplicate plan messageId deduplicated');
    await waitFor(() => sent.some((s) => s.includes(`副脑结果 #${r1.taskNum}（综合任务）`)), 'synth timeout fallback');
    assert.ok(sent.find((s) => s.includes(`副脑结果 #${r1.taskNum}`)).includes('汇总模型超时'));

    // 2. Budget shortfall fallback (doc runs deterministically with doc=false, or budget fails on synth for pure text)
    ctx.cfg.subbrains.allowModelDocBody = false;
    ctx.cfg.subbrains.allowModelTableBody = false;
    ctx.app.usageLedger.checkBudget = () => ({ allowed: false, reason: 'daily limit' });
    const o2 = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'o5-bg', plain: '对照 s.xlsx 和 t.pdf 做复习计划' });
    const r2 = await o2.startPlan({ goal: '预算不足回退', steps: [{ stepId: 'd', kind: 'doc', targetRefs: [docRef] }, { stepId: 't', kind: 'text', focus: '纯文字' }] });
    await waitFor(() => sent.some((s) => s.includes(`副脑结果 #${r2.taskNum}（综合任务）`)), 'budget fallback');
    assert.ok(sent.find((s) => s.includes(`副脑结果 #${r2.taskNum}`)).includes('预算不足'));

    // 3. Cancel propagation mid-flight isolates late output
    let releaseSlow;
    const slowGate = new Promise((r) => { releaseSlow = r; });
    const origRun = ctx.app.subbrains.docSubbrain.runDocTask;
    ctx.app.subbrains.docSubbrain.runDocTask = async (args) => {
      await slowGate;
      return { ...(await origRun(args)), answer: 'LATE_PLAN_LEAK' };
    };
    const o3 = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'o5-c', plain: '对照 s.xlsx 和 t.pdf 做复习计划' });
    const rc = await o3.startPlan({ goal: '取消测试', steps: [{ stepId: 'd', kind: 'doc', targetRefs: [docRef] }] });
    await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'o5-cancel', plain: `取消副脑 #${rc.taskNum}` });
    releaseSlow();
    await sleep(100);
    assert.ok(!sent.some((s) => s.includes('LATE_PLAN_LEAK')), 'late cancelled plan result MUST NOT be delivered');
  } finally { cleanupApp(ctx); }
});

// O6: Coexistence — two Phase 4 text helpers + one heavy doc task + ordinary chat
await run('O6 coexistence: two text helpers + one heavy doc + ordinary chat', async () => {
  const ctx = makeApp('o6');
  try {
    const sent = [];
    const gates = [];
    ctx.app.onebot.sendPrivateMsg = async (_uid, segs) => { sent.push(segs.map((s) => s.data?.text || '').join('')); return { message_id: sent.length }; };
    ctx.app.llmClient.chat = async (req) => {
      if (!req.tools?.length) {
        let rel;
        const g = new Promise((r) => { rel = r; });
        gates.push(rel);
        await g;
        return { message: { content: `TH_DONE_${gates.length}` }, model: 'mock', usage: {} };
      }
      return { message: { role: 'assistant', content: 'CHAT_FIRST_O6' }, model: 'mock', usage: {} };
    };
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'coex.pdf'), textbookPdf);

    // Launch two Phase 4 text helpers (#1, #2)
    await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'th1', plain: '副脑 第一个文字任务' });
    await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'th2', plain: '副脑 第二个文字任务' });
    // Launch heavy doc task (#3)
    const oDoc = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'hd3', plain: '帮我读一下 coex.pdf' });
    const rDoc = await oDoc.start({ kind: 'doc', targetRefs: oDoc.candidateRefs });
    assert.equal(rDoc.taskNum, 3, 'monotonic unified numbering across text helpers and doc subbrain');

    // Ordinary chat completes immediately while all 3 background jobs run!
    await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'c-now', plain: '你在吗' });
    assert.ok(sent.includes('CHAT_FIRST_O6'));

    await waitFor(() => sent.some((s) => s.includes('副脑结果 #3（文档）')), 'doc #3 completes while text helpers parked');
    for (const rel of gates) rel();
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #1')) && sent.some((s) => s.includes('副脑结果 #2')), 'both text helpers complete');
  } finally { cleanupApp(ctx); }
});

// O7: Default-OFF compatibility
await run('O7 default-OFF: orchestrator=false never exposes delegate_plan', async () => {
  const ctx = makeApp('o7', { orchestrator: false });
  try {
    let sawDelegatePlan = false;
    ctx.app.onebot.sendPrivateMsg = async () => ({ message_id: 1 });
    ctx.app.llmClient.chat = async (req) => {
      if ((req.tools || []).some((t) => t.function?.name === 'delegate_plan')) sawDelegatePlan = true;
      return { message: { role: 'assistant', content: 'OK' }, model: 'mock', usage: {} };
    };
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 't.pdf'), textbookPdf);
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 's.xlsx'), scheduleXlsx);
    await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'o7', plain: '对照 s.xlsx 和 t.pdf 做复习计划' });
    assert.equal(sawDelegatePlan, false);
  } finally { cleanupApp(ctx); }
});

console.log(`SUBBRAIN_ORCHESTRATOR_OK passed=${passed} failed=0`);
process.exit(0);
