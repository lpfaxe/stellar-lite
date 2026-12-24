// Offline verification for Phase 5D (Non-financial Table Specialist Sub-brain).
// Zero network access; isolated temp dataDir & heavyLockPath; verifies against pre-computed ground truth.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createStellarLiteApp } from '../core/app.js';
import { loadExcelJs } from '../tools/office/index.js';
import { validateXlsxPackage } from '../tools/office/excel-comparison.js';
import { readTabularBuffer } from '../core/work/finance/tabular-reader.js';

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

function makeApp(label, extraSubbrains = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `p5d-${label}-`));
  const lockPath = path.join(dir, 'heavy.lock');
  const app = createStellarLiteApp({ dataDir: dir });
  const cfg = app.getConfig();
  const id = '1000000001';
  Object.assign(cfg, {
    characterId: 'vela',
    ownerQQ: id,
    qq: { ...cfg.qq, enabled: true, debounceMs: 0 },
    snowluma: { enabled: true },
    media: { ...cfg.media, resources: { heavyLockPath: lockPath } },
    subbrains: { enabled: true, doc: true, table: true, allowModelTableBody: false, ...extraSubbrains },
  });
  return { app, dir, id, key: 'private:' + id, cfg, lockPath };
}

function cleanupApp(ctx) {
  try { ctx.app.stop(); } catch {}
  try { fs.rmSync(ctx.dir, { recursive: true, force: true }); } catch {}
}

function encodeGbkBuffer(text) {
  // Build minimal valid GBK bytes for test strings via iconv-like fallback? Node has no GBK encoder built-in,
  // so construct raw GBK bytes for '编号,课程,分数' + row!
  // '编号' B1 E0 BA C5; '课程' BF CE B3 CC; '分数' B7 D6 CA FD; '代数' B8 DF CA FD
  return Buffer.concat([
    Buffer.from([0xB1, 0xE0, 0xBA, 0xC5]), Buffer.from(','),
    Buffer.from([0xBF, 0xCE, 0xB3, 0xCC]), Buffer.from(','),
    Buffer.from([0xB7, 0xD6, 0xCA, 0xFD]), Buffer.from('\r\n'),
    Buffer.from('202601010000001234,'), Buffer.from([0xB8, 0xDF, 0xCA, 0xFD]), Buffer.from(',90\r\n'),
  ]);
}

function makeZipBombBuffer() {
  // Single stored/deflated zip entry claiming huge uncompressed size (ratio > 100)
  const payload = Buffer.alloc(150_000, 0x41); // 'A' * 150KB compresses to < 300 bytes!
  const comp = zlib.deflateRawSync(payload);
  const name = Buffer.from('xl/workbook.xml');
  const crc = 0x12345678;
  const localHdr = Buffer.alloc(30);
  localHdr.writeUInt32LE(0x04034b50, 0);
  localHdr.writeUInt16LE(20, 4);
  localHdr.writeUInt16LE(8, 8);
  localHdr.writeUInt32LE(crc, 14);
  localHdr.writeUInt32LE(comp.length, 18);
  localHdr.writeUInt32LE(payload.length, 22);
  localHdr.writeUInt16LE(name.length, 26);

  const cdHdr = Buffer.alloc(46);
  cdHdr.writeUInt32LE(0x02014b50, 0);
  cdHdr.writeUInt16LE(20, 4);
  cdHdr.writeUInt16LE(20, 6);
  cdHdr.writeUInt16LE(8, 10);
  cdHdr.writeUInt32LE(crc, 16);
  cdHdr.writeUInt32LE(comp.length, 20);
  cdHdr.writeUInt32LE(payload.length, 24);
  cdHdr.writeUInt16LE(name.length, 28);
  cdHdr.writeUInt32LE(0, 42);

  const cdOffset = localHdr.length + name.length + comp.length;
  const cdSize = cdHdr.length + name.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([localHdr, name, comp, cdHdr, name, eocd]);
}

const ExcelJS = await loadExcelJs();
async function buildMultiSheetXlsx() {
  const wb = new ExcelJS.Workbook();
  const ws1 = wb.addWorksheet('课程安排');
  ws1.addRow(['编号', '日期', '时段', '课程', '学时(小时)']);
  ws1.addRow(['202601010000001234', new Date('2026-12-23T00:00:00Z'), '上午', '材料科学第1章', 2]);
  ws1.addRow(['202601010000001235', new Date('2026-12-23T00:00:00Z'), '上午', '高等数学第2章', 0]); // zero + slot conflict!
  ws1.addRow(['202601010000001236', new Date('2026-12-24T00:00:00Z'), '下午', '有机化学第3章', null]); // empty (MUST NOT count in avg!)
  ws1.addRow(['202601010000001237', new Date('2026-12-25T00:00:00Z'), '上午', '物理化学', 4]);
  ws1.addRow(['202601010000001237', new Date('2026-12-25T00:00:00Z'), '上午', '物理化学', 4]); // duplicate row!
  // Formula cell that MUST NOT be executed
  const fRow = ws1.addRow(['202601010000001238', new Date('2026-12-25T00:00:00Z'), '晚上', '=cmd|\' /C calc\'!A0', { formula: 'SUM(E2:E3)', result: 999 }]);
  assert.ok(fRow);

  // Sheet 2 for cross-sheet reconciliation
  const ws2 = wb.addWorksheet('教学计划');
  ws2.addRow(['编号', '课程', '学时(小时)']);
  ws2.addRow(['202601010000001234', '材料科学第1章', 3]); // mismatch: 2 vs 3!
  ws2.addRow(['202601010000009999', '线性代数', 2]); // only in sheet 2!

  // Sheet 3 with extreme outlier numeric values
  const ws3 = wb.addWorksheet('实验耗时');
  ws3.addRow(['项目', '耗时(分钟)']);
  ws3.addRow(['滴定A', 10]);
  ws3.addRow(['滴定B', 11]);
  ws3.addRow(['滴定C', 10]);
  ws3.addRow(['滴定D', 12]);
  ws3.addRow(['异常E', 900]); // > 3x median (11)

  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

const multiXlsx = await buildMultiSheetXlsx();

let passed = 0;
async function run(name, fn) {
  await fn();
  passed += 1;
  console.log(`[PASS] ${name}`);
}

// D1–D5: Multi-sheet truth, empty vs zero, duplicate/conflict/date/outlier, formula non-exec, cross-sheet reconcile, safe export
await run('D1-D5 multi-sheet truth, empty vs zero, conflict, duplicate, outlier, formula non-exec, reconcile, safe export', async () => {
  const ctx = makeApp('d1');
  try {
    assert.equal(typeof ctx.app.onebot.sendPrivateFile, 'undefined', 'production OneBotClient has no sendPrivateFile');
    assert.equal(typeof ctx.app.onebot.uploadPrivateFile, 'function', 'production OneBotClient exposes uploadPrivateFile');
    const sent = [];
    const uploaded = [];
    ctx.app.onebot.call = async (action, params) => {
      if (action === 'send_private_msg') {
        const text = Array.isArray(params.message) ? params.message.map((s) => s.data?.text || '').join('') : String(params.message || '');
        sent.push(text);
        return { message_id: sent.length };
      }
      if (action === 'upload_private_file') {
        assert.equal(String(params.user_id), ctx.id);
        assert.equal(params.upload_file, true);
        assert.ok(String(params.file || '').startsWith('base64://'), 'must upload base64:// actual bytes, not raw path');
        const bytes = Buffer.from(params.file.slice(9), 'base64');
        uploaded.push({ name: params.name, bytes });
        return { file_id: `fid_tbl_${uploaded.length}` };
      }
      throw new Error(`unexpected OneBot action: ${action}`);
    };

    const srcPath = path.join(ctx.app.paths.filesDir, 'course_schedule.xlsx');
    fs.writeFileSync(srcPath, multiXlsx);
    const srcHashBefore = fs.readFileSync(srcPath).toString('hex');

    const offer = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'd1', plain: '帮我统计核对 course_schedule.xlsx 并导出表格' });
    assert.ok(offer);
    assert.ok(offer.allowedKinds.includes('table'));
    const r = await offer.start({ kind: 'table', targetRefs: offer.candidateRefs });
    assert.equal(r.accepted, true);
    await waitFor(() => uploaded.length === 1 && ctx.app.subbrains.status().activeCount === 0, 'table export finished');

    const out = sent.find((s) => s.includes('副脑结果 #1（表格）'));
    // Hand-calculated ground truth for 课程安排 column 学时(小时):
    // Rows E2..E7: [2, 0, empty, 4, 4, formula] => numericCount=4 (2,0,4,4), zeroCount=1, emptyCount=1, sum=10, avg=2.5!
    assert.ok(out.includes('数值 4 个（含零值 1 个），空值 1 个，合计 10，均值 2.5'), `ground truth mismatch in:\n${out}`);
    assert.ok(out.includes('【冲突】时间/时段冲突') && out.includes('2026-12-23 上午'), 'schedule slot conflict detected');
    assert.ok(out.includes('重复行：') && out.includes('[课程安排!5,6]'), 'duplicate row physical index detected');
    assert.ok(out.includes('公式未执行提示') && out.includes('课程安排!7'), 'formula cells flagged & not executed');
    assert.ok(out.includes('extreme_outlier'), 'numeric outlier detected');
    assert.ok(out.includes('跨表核对') && out.includes('202601010000009999') && out.includes('2 vs 3') === false && out.includes('2 [课程安排!2]') && out.includes('3 [教学计划!2]'), 'cross-sheet diff with exact sheet!row');

    // Source file MUST NOT be overwritten
    assert.equal(fs.readFileSync(srcPath).toString('hex'), srcHashBefore, 'source workbook unchanged');
    // Exported workbook MUST exist inside subbrain-tables/ and match exact uploaded bytes!
    const tablesDir = path.join(ctx.app.paths.mediaDir, 'subbrain-tables');
    const diskPath = path.join(tablesDir, uploaded[0].name);
    assert.ok(fs.existsSync(diskPath), 'exported workbook exists in subbrain-tables/');
    assert.deepEqual(uploaded[0].bytes, fs.readFileSync(diskPath), 'uploaded base64 bytes match disk file');
    validateXlsxPackage(uploaded[0].bytes);
    const rec = ctx.app.subbrains.status().results[0];
    assert.equal(rec.textConfirmed, true);
    assert.equal(rec.fileConfirmed, true);
    assert.equal(rec.fileReceiptId, 'fid_tbl_1');
  } finally { cleanupApp(ctx); }
});

// D3b: GB18030 CSV encoding & long 18-digit text ID preservation + CSV safe export
await run('D3b GB18030 CSV, long ID preservation, CSV formula-injection neutralization', async () => {
  const ctx = makeApp('d3b');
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
        assert.equal(String(params.user_id), ctx.id);
        assert.ok(String(params.file || '').startsWith('base64://'));
        uploaded.push({ name: params.name, bytes: Buffer.from(params.file.slice(9), 'base64') });
        return { file_id: `fid_csv_${uploaded.length}` };
      }
      throw new Error(`unexpected OneBot action: ${action}`);
    };
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'gbk_scores.csv'), encodeGbkBuffer());
    const o = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'gbk', plain: '帮我汇总 gbk_scores.csv 并导出 csv' });
    await o.start({ kind: 'table', targetRefs: o.candidateRefs });
    await waitFor(() => uploaded.length === 1 && ctx.app.subbrains.status().activeCount === 0, 'gbk csv done');
    const out = sent.find((s) => s.includes('副脑结果 #1'));
    assert.ok(out.includes('gb18030') && out.includes('合计 90'), `gbk decode failed: ${out}`);
    const parsedExp = readTabularBuffer(uploaded[0].bytes);
    assert.equal(parsedExp.sheets[0].rows[1].cells[0].text, '202601010000001234', '18-digit ID preserved verbatim');

    // CSV formula injection escaping
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'inj.csv'), '名称,公式\nA,"=SUM(1,2)"\n', 'utf8');
    const o2 = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'inj', plain: '帮我统计 inj.csv 并导出 csv' });
    await o2.start({ kind: 'table', targetRefs: o2.candidateRefs });
    await waitFor(() => uploaded.length === 2 && ctx.app.subbrains.status().activeCount === 0, 'inj csv export');
    const exportedCsv = uploaded[1].bytes.toString('utf8');
    assert.ok(exportedCsv.includes("'=SUM(1,2)"), `CSV formula must be escaped: ${exportedCsv}`);
  } finally { cleanupApp(ctx); }
});

// D6: Same-name ambiguity + zip bomb rejection
await run('D6 ambiguity clarification and zip bomb rejection', async () => {
  const ctx = makeApp('d6');
  try {
    const sent = [];
    ctx.app.onebot.sendPrivateMsg = async (_uid, segs) => { sent.push(segs.map((s) => s.data?.text || '').join('')); return { message_id: sent.length }; };
    await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'a1', plain: '[文件: data.csv]', files: [{ name: 'data.csv', size: 10, fileId: 'f1' }] });
    await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'a2', plain: '[文件: data.csv]', files: [{ name: 'data.csv', size: 20, fileId: 'f2' }] });
    const ambOffer = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'a3', plain: '帮我汇总 data.csv' });
    const ambRes = await ambOffer.start({ kind: 'table' });
    assert.equal(ambRes.ambiguous, true);

    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'bomb.xlsx'), makeZipBombBuffer());
    const bombOffer = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'b1', plain: '帮我汇总 bomb.xlsx' });
    await bombOffer.start({ kind: 'table', targetRefs: bombOffer.candidateRefs });
    await waitFor(() => sent.some((s) => s.includes('压缩比') || s.includes('bomb.xlsx') && s.includes('未能完成')), 'zip bomb rejected');
  } finally { cleanupApp(ctx); }
});

// D7: Strict financial exclusion (WeChat CSV, Alipay CSV, Bank XLSX with innocent filename)
await run('D7 strict financial exclusion for wallet CSV and bank statement XLSX', async () => {
  const ctx = makeApp('d7');
  try {
    const sent = [];
    ctx.app.onebot.sendPrivateMsg = async (_uid, segs) => { sent.push(segs.map((s) => s.data?.text || '').join('')); return { message_id: sent.length }; };
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'innocent_wx.csv'), '交易时间,交易类型,交易对方,收/支,金额(元),交易单号\n2026-12-01,消费,商店,支出,100,WX123\n', 'utf8');
    const bankWb = new ExcelJS.Workbook();
    const bs = bankWb.addWorksheet('Sheet1');
    bs.addRow(['记账日期', '借方发生额', '贷方发生额', '余额']);
    bs.addRow(['2026-12-01', 100, 0, 5000]);
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'summary.xlsx'), Buffer.from(await bankWb.xlsx.writeBuffer()));

    // Blocked at material registry bind time!
    const wxOffer = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'wx1', plain: '帮我汇总 innocent_wx.csv' });
    const wxRes = await wxOffer.start({ kind: 'table' });
    assert.equal(wxRes.code, 'financial_material_blocked');

    const bkOffer = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'bk1', plain: '帮我汇总 summary.xlsx' });
    const bkRes = await bkOffer.start({ kind: 'table' });
    assert.equal(bkRes.code, 'financial_material_blocked');
  } finally { cleanupApp(ctx); }
});

// D8: Cache reuse, model budget gate, cancel, default-OFF
await run('D8 follow-up cache reuse, budget check, default-OFF', async () => {
  const ctx = makeApp('d8', { allowModelTableBody: true });
  try {
    const sent = [];
    const reqs = [];
    ctx.app.onebot.sendPrivateMsg = async (_uid, segs) => { sent.push(segs.map((s) => s.data?.text || '').join('')); return { message_id: sent.length }; };
    ctx.app.llmClient.chat = async (req) => {
      reqs.push(req);
      return { message: { content: '解释完毕（仅解释，不改数）。' }, model: 'mock', usage: { prompt_tokens: 40, completion_tokens: 15 } };
    };
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'simple.csv'), '名称,数量(个)\n苹果,3\n香蕉,5\n', 'utf8');
    const o1 = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 's1', plain: '帮我统计 simple.csv' });
    await o1.start({ kind: 'table', targetRefs: o1.candidateRefs });
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #1')), 'd8 first');
    assert.equal(ctx.app.subbrains.status().tableParseCount, 1);
    assert.deepEqual(reqs[0].tools, []);

    const o2 = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 's2', plain: '刚才表格里再统计一下 simple.csv' });
    await o2.start({ kind: 'table', targetRefs: o2.candidateRefs });
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #2')), 'd8 second');
    assert.equal(ctx.app.subbrains.status().tableParseCount, 1, 'cached table reused without re-parsing');
    assert.ok(ctx.app.usageLedger.todaySummary(Date.now(), { fresh: true }).turns >= 2);
  } finally { cleanupApp(ctx); }

  const ctxOff = makeApp('d8-off', { enabled: false, table: false });
  try {
    fs.writeFileSync(path.join(ctxOff.app.paths.filesDir, 'a.csv'), 'a,b\n1,2\n', 'utf8');
    assert.equal(ctxOff.app.subbrains.offer({ key: ctxOff.key, userId: ctxOff.id, messageId: 'o', plain: '汇总 a.csv' }), null);
  } finally { cleanupApp(ctxOff); }
});

console.log(`SUBBRAIN_TABLE_OK passed=${passed} failed=0`);
process.exit(0);
