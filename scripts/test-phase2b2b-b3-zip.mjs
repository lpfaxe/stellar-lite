/**
 * Phase 2B-2B Stage B3 + 全链路集成验收：
 * ZIP 批量材料导入、安全解压、内部材料清单、重复检测、部分失败补件恢复、物理/逻辑份数语义区分，
 * 以及 Cetus & Vela 双角色混合材料（CSV/XLSX/Bank/本地PDF/ZIP）零追问自主交付与日志脱敏核验。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createStellarLiteApp } from '../core/app.js';
import { readTabularBuffer } from '../core/work/finance/tabular-reader.js';
import { buildSyntheticXlsx, encodeGb18030 } from './test-phase2b2a-wallets.mjs';
import { buildSyntheticBankDualColCsv } from './test-phase2b2b-b1-bank.mjs';
import { buildSyntheticTextPdf } from './test-phase2b2b-b2-pdf.mjs';

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 纯 Node 构造任意合成 ZIP 压缩包（支持设置 flags、externalAttrs、compression method 等安全反例）
 */
export function buildSyntheticZip(entries = []) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(String(e.name || 'file.csv'), 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data ?? ''), 'utf8');
    const method = e.method !== undefined ? Number(e.method) : (e.compress ? 8 : 0);
    const comp = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const flags = Number(e.flags || 0);
    const extAttrs = Number(e.externalAttrs || 0);
    const crcVal = e.badCrc ? ((crc32(raw) ^ 0xff) >>> 0) : crc32(raw);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(flags, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crcVal, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(0x0314, 4); // version made by UNIX
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crcVal, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(extAttrs >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += lh.length + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `stellar-p2b2b-b3-${tag}-`));
}

function safeRm(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function parseOutputCsvBytes(buf) {
  const wb = readTabularBuffer(buf);
  const rows = wb.sheets[0]?.rows || [];
  if (!rows.length) return { headers: [], records: [] };
  const headers = rows[0].cells.map((c) => c.text);
  const records = rows.slice(1).filter((r) => r.cells.some((c) => c.text !== '')).map((r) => {
    const obj = {};
    for (let i = 0; i < headers.length; i += 1) obj[headers[i]] = r.cells[i]?.text ?? '';
    return obj;
  });
  return { headers, records };
}

function makeIsolatedApp(dir, { roleId = 'cetus', ownerQQ = '100001', clock, onebotMock }) {
  const dataDir = path.join(dir, `data-${roleId}`);
  fs.mkdirSync(path.join(dataDir, 'state'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'work'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    characterId: roleId,
    ownerQQ,
    selfName: roleId === 'cetus' ? 'Cetus' : 'Vela',
    snowluma: { enabled: true, targetUin: roleId === 'cetus' ? '900000003' : '900000002' },
    qq: { enabled: true, debounceMs: 0, allowAllWhenEmpty: false, allowPrivates: [], allowGroups: [] },
    autonomy: { enabled: false, quietHours: ['23:30', '08:30'] },
    coordinator: { enabled: false, dryRun: true },
    work: {
      enabled: true,
      maxRunsPerDay: 6,
      delegation: { enabled: true, stagingTtlMs: 3600_000, maxSendAttempts: 3, retryBackoffMs: 5_000 },
    },
    memory: { worker: false, model: false },
    inbox: { enabled: false },
    proactive: { enabled: false },
    life: { enabled: false },
    model: { provider: 'mock', model: 'mock', apiKey: 'test-only-placeholder' },
  }, null, 2));
  const app = createStellarLiteApp({ dataDir });
  if (onebotMock) {
    app.onebot.sendPrivateMsg = onebotMock.sendPrivateMsg;
    app.onebot.uploadPrivateFile = onebotMock.uploadPrivateFile;
    app.onebot.getPrivateFileUrl = onebotMock.getPrivateFileUrl;
  }
  if (clock && app.delegationService) app.delegationService.now = () => clock.now;
  app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });
  return app;
}

async function runTests() {
  let passed = 0;
  let failed = 0;
  async function test(name, fn) {
    try {
      await fn();
      console.log(`[PASS] ${name}`);
      passed += 1;
    } catch (err) {
      console.error(`[FAIL] ${name}:`, err?.stack || err);
      failed += 1;
    }
  }

  const zipMod = await import('../core/work/finance/zip-adapter.js');
  const stmtMod = await import('../core/work/finance/statement-processor.js');
  const { ZIP_PARSER_VERSION, parseZipBatchMaterial } = zipMod;
  const { createStatementLedgerProcessor } = stmtMod;

  const wxCsv = Buffer.from([
    '微信支付账单明细',
    '微信号：[wx_zip_owner]',
    '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,银行流水号,备注',
    '2026-12-11 10:00:00,商户消费,精品超市,生鲜,支出,¥100.00,招行借记卡(8899),支付成功,WX_Z_01,MZ_1,NUCC202612110001,/',
  ].join('\n'), 'utf8');

  const bkCsv = buildSyntheticBankDualColCsv({
    accountLine: '银行账号：[6222021001008899123]',
    cardLine: '卡号尾号：8899',
    rows: [
      ['2026-12-11 10:00:15', '2026-12-11', '快捷支付消费', '财付通-精品超市', '100.00', '', '900.00', 'CNY', '交易成功', 'BK_Z_01', 'NUCC202612110001', '微信扣款'],
      ['2026-12-11 14:00:00', '2026-12-11', 'POS消费', '面包店', '30.00', '', '870.00', 'CNY', '交易成功', 'BK_Z_02', '', '面包'],
    ],
  });

  const aliCsv = encodeGb18030([
    '支付宝交易记录明细查询',
    '支付宝账号：[ali_zip@example.com]',
    '交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注',
    '2026-12-11 16:00:00,餐饮美食,咖啡馆,c@example.com,拿铁,支出,25.00,余额,交易成功,2026121122001400000000000001,MA_Z1,/',
  ].join('\n') + '\n');

  // ---------------------------------------------------------------------------
  // B3-1: 区分 XLSX 与通用 ZIP + 安全限制（路径穿越/符号链接/加密/嵌套ZIP/压缩炸弹/超成员数/不支持类型）
  // ---------------------------------------------------------------------------
  await test('B3-1: 区分 XLSX 与通用 ZIP 及安全红线拦截（路径穿越/符号链接/加密/嵌套/炸弹/坏CRC/不支持成员）', async () => {
    assert.equal(ZIP_PARSER_VERSION, 'zip-batch-parser-v1');
    const proc = createStatementLedgerProcessor();

    // XLSX 不得被通用 ZIP 误截获，仍正常走表格路径
    const normalXlsx = buildSyntheticXlsx({
      sheets: [{
        name: '微信',
        rows: [
          { rowNum: 1, cells: ['微信支付账单明细'] },
          { rowNum: 2, cells: ['微信号：[wx_xlsx_ok]'] },
          { rowNum: 3, cells: ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)', '支付方式', '当前状态', '交易单号', '商户单号', '备注'] },
          { rowNum: 4, cells: ['2026-12-11 10:00:00', '商户消费', '超市', '商品', '支出', '¥50.00', '零钱', '支付成功', 'WX_X1', 'M1', '/'] },
        ],
      }],
    });
    const parsedXlsx = await proc.parseMaterial({ material: { materialId: 'm_xlsx' }, rawBytes: normalXlsx });
    assert.equal(parsedXlsx.container, 'xlsx');
    assert.equal(parsedXlsx.rows.length, 1);

    // 路径穿越
    const traversalZip = buildSyntheticZip([{ name: '../evil.csv', data: wxCsv }]);
    await assert.rejects(() => proc.parseMaterial({ material: { materialId: 'z_trav' }, rawBytes: traversalZip }), (e) => e.code === 'zip_path_traversal');

    // 符号链接（UNIX S_IFLNK = 0o120000 << 16）
    const symlinkZip = buildSyntheticZip([{ name: 'link.csv', data: '/etc/passwd', externalAttrs: (0o120777 << 16) }]);
    await assert.rejects(() => proc.parseMaterial({ material: { materialId: 'z_sym' }, rawBytes: symlinkZip }), (e) => e.code === 'zip_symlink_forbidden');

    // 压缩炸弹（200KB 全零压到几百字节 -> 压缩比 > 100）
    const bombZip = buildSyntheticZip([{ name: 'bomb.csv', data: Buffer.alloc(300_000, 0x30), compress: true }]);
    await assert.rejects(() => proc.parseMaterial({ material: { materialId: 'z_bomb' }, rawBytes: bombZip }), (e) => e.code === 'zip_bomb_detected');

    // 超过成员上限
    const manyZip = buildSyntheticZip(Array.from({ length: 5 }, (_, i) => ({ name: `f${i}.csv`, data: wxCsv })));
    await assert.rejects(() => parseZipBatchMaterial(manyZip, { limits: { maxEntries: 3 } }), (e) => e.code === 'zip_too_many_entries');

    // 嵌套 ZIP、加密成员、坏 CRC、不支持的可执行文件成员 -> 全部记入 failedMembers 绝不放行
    const innerZip = buildSyntheticZip([{ name: 'inner.csv', data: wxCsv }]);
    const mixedBadZip = buildSyntheticZip([
      { name: 'wx.csv', data: wxCsv },
      { name: 'nested.zip', data: innerZip },
      { name: 'secret.csv', data: wxCsv, flags: 0x0001 },
      { name: 'badcrc.csv', data: wxCsv, badCrc: true },
      { name: 'run.exe', data: 'MZ_FAKE' },
    ]);
    const parsedBad = await proc.parseMaterial({ material: { materialId: 'z_part' }, rawBytes: mixedBadZip });
    assert.equal(parsedBad.partialFailure, true);
    const codes = parsedBad.archiveManifest.failedMembers.map((x) => x.code);
    assert.ok(codes.includes('zip_nested_archive_forbidden'));
    assert.ok(codes.includes('zip_member_encrypted'));
    assert.ok(codes.includes('zip_member_corrupted'));
    assert.ok(codes.includes('zip_unsupported_member'));
  });

  // ---------------------------------------------------------------------------
  // B3-2: ZIP 内部材料清单 + 内部同内容副本去重 + 跨渠道 130 元人工真值 + 来源可追溯
  // ---------------------------------------------------------------------------
  await test('B3-2: ZIP 内部材料清单、内部副本去重与跨渠道 130 元人工真值', async () => {
    const proc = createStatementLedgerProcessor();
    const batchZip = buildSyntheticZip([
      { name: 'statements/wechat.csv', data: wxCsv, compress: true },
      { name: 'statements/wechat_copy.csv', data: wxCsv, compress: true }, // 同内容副本
      { name: 'statements/bank.csv', data: bkCsv, compress: true },
    ]);
    const parsed = await proc.parseMaterial({ material: { materialId: 'z_ok' }, rawBytes: batchZip });
    assert.equal(parsed.container, 'zip');
    assert.equal(parsed.partialFailure, false);
    assert.equal(parsed.archiveManifest.physicalAttachments, 1);
    assert.equal(parsed.archiveManifest.totalMembers, 3);
    assert.equal(parsed.archiveManifest.validStatementMembers, 2, '内部副本去重后有效独立账单恰为 2');
    assert.equal(parsed.archiveManifest.duplicateMembers.length, 1);
    assert.equal(parsed.archiveManifest.failedMembers.length, 0);

    const computed = await proc.computeResult({
      parsedMaterials: [{ materialId: 'z_ok', contentSha256: parsed.materialSha256, output: parsed }],
      corrections: [],
    });
    assert.equal(computed.currencySummaries.CNY.consumptionGrossMinor, 13000, '人工真值：微信 100 + 银行镜像去重 + 银行独立 30 = 13000 分');
    assert.equal(computed.pendingReviewItems.length, 0);
    const outCsv = parseOutputCsvBytes(computed.fileBytes);
    assert.ok(outCsv.records.some((r) => r.raw_tx_id === 'WX_Z_01' && r.sheet.includes('wechat.csv')));
    assert.ok(outCsv.records.some((r) => r.raw_tx_id === 'BK_Z_02' && r.sheet.includes('bank.csv')));
  });

  // ---------------------------------------------------------------------------
  // B3-3: ZIP 部分成员失败阻断 + 重启保持 + 同名补交复用 ZIP 解析检查点 + 同内容跨包去重
  // ---------------------------------------------------------------------------
  await test('B3-3: ZIP 部分失败绝不假交付、重启保持、补件复用 ZIP 检查点与跨包同内容去重', async () => {
    const dir = makeTmp('zip-partial-recover');
    try {
      const clock = { now: Date.parse('2026-12-21T17:00:00+08:00') };
      const sends = [];
      const counters = { parse: 0, compute: 0 };
      const partialZip = buildSyntheticZip([
        { name: 'wx_ok.csv', data: wxCsv },
        { name: 'ali_fix.csv', data: 'NOT_A_STATEMENT_CORRUPT' },
      ]);
      const fMap = new Map([
        ['z1', { bytes: partialZip, name: '账单合集.zip' }],
        ['ali_fixed', { bytes: aliCsv, name: 'ali_fix.csv' }],
        ['wx_dup', { bytes: wxCsv, name: 'wechat_separate.csv' }],
      ]);
      const onebot = {
        async getPrivateFileUrl(_u, id) { const f = fMap.get(id); return { url: `mock://${id}`, bytes: f.bytes, name: f.name }; },
        async sendPrivateMsg(_u, m) { sends.push({ kind: 'text', text: String(m || '') }); return { message_id: `zp_t_${sends.length}` }; },
        async uploadPrivateFile(_u, { file, name }) {
          const csvText = Buffer.from(String(file || '').replace(/^base64:\/\//, ''), 'base64').toString('utf8');
          sends.push({ kind: 'file', name, csvText });
          return { file_id: `zp_f_${sends.length}` };
        },
      };
      const base = createStatementLedgerProcessor();
      const wrap = () => ({
        ruleVersion: base.ruleVersion,
        async parseMaterial(a) { counters.parse += 1; return base.parseMaterial(a); },
        async computeResult(a) { counters.compute += 1; return base.computeResult(a); },
      });

      let app = makeIsolatedApp(dir, { roleId: 'cetus', ownerQQ: '100001', clock, onebotMock: onebot });
      app.delegationService.registerProcessor(wrap());

      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'p1', plain: '[文件:账单合集.zip]', files: [{ name: '账单合集.zip', fileId: 'z1' }], images: [], records: [], forwardIds: [] });
      clock.now += 1000;
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'p2', plain: '帮我核对压缩包里的这两份账单，把重复的纠正一下，整理成表格给我。', files: [], images: [], records: [], forwardIds: [] });
      clock.now += 5000; await app.scheduler.tick(clock.now);

      let dlg = app.delegationService.summary().delegations[0];
      assert.equal(dlg.status, 'needs_materials', 'ZIP 部分成员失败严禁交付为完整账本');
      assert.equal(counters.parse, 1);
      assert.equal(counters.compute, 0);
      assert.equal(sends.filter((s) => s.kind === 'file').length, 0);
      assert.ok(dlg.missing.some((x) => x.kind === 'zip_partial_member_failed'));

      // 重启仍阻断
      app.stop();
      app = makeIsolatedApp(dir, { roleId: 'cetus', ownerQQ: '100001', clock, onebotMock: onebot });
      app.delegationService.registerProcessor(wrap());
      clock.now += 5000; await app.scheduler.tick(clock.now);
      assert.equal(app.delegationService.summary().delegations[0].status, 'needs_materials');
      assert.equal(counters.compute, 0);

      // 补交与 ZIP 内完全相同的 wx_ok.csv 副本 -> 不应解决 ali_fix.csv 缺口，也不重复核算
      clock.now += 2000;
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'p3', plain: '[文件:wechat_separate.csv]', files: [{ name: 'wechat_separate.csv', fileId: 'wx_dup' }], images: [], records: [], forwardIds: [] });
      clock.now += 5000; await app.scheduler.tick(clock.now);
      assert.equal(app.delegationService.summary().delegations[0].status, 'needs_materials');
      assert.equal(counters.compute, 0);

      // 补交修复后的 ali_fix.csv -> 复用 ZIP 检查点（ZIP 绝不重解析），合并微信 100 + 支付宝 25 = 125.00 元 (12500 分)
      clock.now += 2000;
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'p4', plain: '[文件:ali_fix.csv]', files: [{ name: 'ali_fix.csv', fileId: 'ali_fixed' }], images: [], records: [], forwardIds: [] });
      clock.now += 5000; await app.scheduler.tick(clock.now);
      clock.now += 5000; await app.scheduler.tick(clock.now);

      dlg = app.delegationService.summary().delegations[0];
      assert.equal(dlg.status, 'delivered');
      assert.equal(counters.parse, 3, 'ZIP(1) + 单独副本(1) + 修复补件(1) = 3，ZIP 检查点已复用未重解析');
      assert.equal(counters.compute, 1);
      assert.equal(app.delegationService.getResultDetails(dlg.delegationId).currencySummaries.CNY.consumptionGrossMinor, 12500, '同内容单独副本与 ZIP 内微信严禁重复累加，合计 100+25=125 元');
      const csvText = sends.find((s) => s.kind === 'file').csvText;
      assert.equal(csvText.includes('WX_Z_01'), true);
      assert.equal(csvText.includes('2026121122001400000000000001'), true);
      app.stop();
    } finally { safeRm(dir); }
  });

  // ---------------------------------------------------------------------------
  // B3-4: 物理附件 vs 压缩包内份数澄清 + ZIP 内纯副本不足两份 + ZIP 平台越范围拦截
  // ---------------------------------------------------------------------------
  await test('B3-4: 物理附件与包内份数区分澄清、纯副本不足两份与 ZIP 平台范围约束', async () => {
    const dupOnlyZip = buildSyntheticZip([
      { name: 'a.csv', data: wxCsv },
      { name: 'b.csv', data: wxCsv },
    ]);
    const wxAliZip = buildSyntheticZip([
      { name: 'wx.csv', data: wxCsv },
      { name: 'ali.csv', data: aliCsv },
    ]);

    const cases = [
      { label: 'dup_inside_zip', zip: dupOnlyZip, prompt: '帮我核对压缩包里的这两份账单，把重复的纠正一下，整理成表格给我。', expectedKind: 'missing_expected_material' },
      { label: 'two_attachments_vs_one_zip', zip: wxAliZip, prompt: '帮我核对这两个附件，把重复的纠正一下，整理成表格给我。', expectedKind: 'archive_attachment_count_ambiguous' },
      { label: 'zip_out_of_scope_wx_only', zip: wxAliZip, prompt: '请只核对微信账单，把重复的纠正一下，整理成表格给我。', expectedKind: 'out_of_scope_platform_material' },
    ];
    for (const c of cases) {
      const dir = makeTmp(`b34-${c.label}`);
      try {
        const clock = { now: Date.parse('2026-12-21T17:30:00+08:00') };
        const sends = [];
        const counters = { parse: 0, compute: 0 };
        const base = createStatementLedgerProcessor();
        const app = makeIsolatedApp(dir, {
          roleId: 'vela', ownerQQ: '100001', clock,
          onebotMock: {
            async getPrivateFileUrl() { return { url: 'mock://z', bytes: c.zip, name: '账单包.zip' }; },
            async sendPrivateMsg(_u, m) { sends.push({ kind: 'text', text: String(m || '') }); return { message_id: `c_t_${sends.length}` }; },
            async uploadPrivateFile(_u, { name }) { sends.push({ kind: 'file', name }); return { file_id: `c_f_${sends.length}` }; },
          },
        });
        app.delegationService.registerProcessor({
          ruleVersion: base.ruleVersion,
          async parseMaterial(a) { counters.parse += 1; return base.parseMaterial(a); },
          async computeResult(a) { counters.compute += 1; return base.computeResult(a); },
        });
        await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm1', plain: '[文件:账单包.zip]', files: [{ name: '账单包.zip', fileId: 'z' }], images: [], records: [], forwardIds: [] });
        await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm2', plain: c.prompt, files: [], images: [], records: [], forwardIds: [] });
        clock.now += 5000; await app.scheduler.tick(clock.now);
        const dlg = app.delegationService.summary().delegations[0];
        assert.equal(dlg.status, 'needs_materials', `${c.label} 必须进入 needs_materials`);
        assert.equal(counters.compute, 0);
        assert.equal(sends.filter((s) => s.kind === 'file').length, 0);
        assert.ok(dlg.missing.some((x) => x.kind === c.expectedKind), `${c.label} 应包含缺口类型 ${c.expectedKind}`);
        app.stop();
      } finally { safeRm(dir); }
    }
  });

  // ---------------------------------------------------------------------------
  // B3-5: Cetus & Vela 双角色全混合材料（ZIP[微信+支付宝+银行] + 本地文本 PDF）零追问自主交付 + 取消/未知回执冻结/日志脱敏
  // ---------------------------------------------------------------------------
  for (const roleId of ['cetus', 'vela']) {
    await test(`B3-5-${roleId}: ${roleId} 全混合材料(ZIP+本地PDF)零追问自主交付、取消/未知回执冻结与日志零原文敏感信息`, async () => {
      const dir = makeTmp(`full-2b2b-${roleId}`);
      try {
        const clock = { now: Date.parse('2026-12-21T18:00:00+08:00') };
        const sends = [];
        const counters = { parse: 0, compute: 0 };
        const fullZip = buildSyntheticZip([
          { name: 'wx.csv', data: wxCsv, compress: true }, // 100.00 (mirror w/ bank)
          { name: 'bk.csv', data: bkCsv, compress: true }, // 100.00 mirror + 30.00 independent
          { name: 'ali.csv', data: aliCsv, compress: true }, // 25.00 independent
        ]);
        const bankPdf = buildSyntheticTextPdf({
          pages: [[
            { x: 30, y: 800, text: '个人银行账户交易明细' },
            { x: 30, y: 780, text: '银行账号：[6222021001009988776]' },
            { x: 30, y: 750, text: '交易时间' }, { x: 130, y: 750, text: '记账日期' }, { x: 200, y: 750, text: '交易摘要' }, { x: 280, y: 750, text: '交易对方' }, { x: 350, y: 750, text: '借方发生额(支出)' }, { x: 420, y: 750, text: '贷方发生额(收入)' }, { x: 480, y: 750, text: '账户余额(元)' }, { x: 540, y: 750, text: '核心流水号' },
            { x: 30, y: 730, text: '2026-12-12 09:00:00' }, { x: 130, y: 730, text: '2026-12-12' }, { x: 200, y: 730, text: 'POS消费' }, { x: 280, y: 730, text: '花店G' }, { x: 350, y: 730, text: '45.00' }, { x: 420, y: 730, text: '' }, { x: 480, y: 730, text: '955.00' }, { x: 540, y: 730, text: 'PDF_INT_01' },
          ]],
        });
        const fMap = new Map([
          ['zip_all', { bytes: fullZip, name: '2026年12月账单包.zip' }],
          ['pdf_bk', { bytes: bankPdf, name: '补充银行回单.pdf' }],
        ]);
        let freezeFileReceipt = false;
        const onebot = {
          async getPrivateFileUrl(_u, id) { const f = fMap.get(id); return { url: `mock://${id}`, bytes: f.bytes, name: f.name }; },
          async sendPrivateMsg(_u, m) { sends.push({ kind: 'text', text: String(m || '') }); return { message_id: `${roleId}_it_${sends.length}` }; },
          async uploadPrivateFile(_u, { file, name }) {
            const csvText = Buffer.from(String(file || '').replace(/^base64:\/\//, ''), 'base64').toString('utf8');
            sends.push({ kind: 'file', name, csvText });
            if (freezeFileReceipt) return {}; // 模拟无回执 -> unknown_frozen
            return { file_id: `${roleId}_if_${sends.length}` };
          },
        };
        const base = createStatementLedgerProcessor();
        const wrap = (overrideRv) => {
          const p = overrideRv ? createStatementLedgerProcessor({ ruleVersion: overrideRv }) : base;
          return {
            ruleVersion: p.ruleVersion,
            async parseMaterial(a) { counters.parse += 1; return p.parseMaterial(a); },
            async computeResult(a) { counters.compute += 1; return p.computeResult(a); },
          };
        };

        let app = makeIsolatedApp(dir, { roleId, ownerQQ: '100001', clock, onebotMock: onebot });
        app.delegationService.registerProcessor(wrap());

        await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'i1', plain: '[文件:2026年12月账单包.zip]', files: [{ name: '2026年12月账单包.zip', fileId: 'zip_all' }], images: [], records: [], forwardIds: [] });
        clock.now += 2000;
        await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'i2', plain: '[文件:补充银行回单.pdf]', files: [{ name: '补充银行回单.pdf', fileId: 'pdf_bk' }], images: [], records: [], forwardIds: [] });
        clock.now += 2000;
        await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'i3', plain: '帮我核对一下微信、支付宝和银行账单，把重复的纠正一下，整理成表格给我。', files: [], images: [], records: [], forwardIds: [] });

        clock.now += 5000; await app.scheduler.tick(clock.now);
        clock.now += 5000; await app.scheduler.tick(clock.now);

        const dlg = app.delegationService.summary().delegations[0];
        assert.equal(dlg.status, 'delivered');
        assert.equal(counters.parse, 2, 'ZIP(1) + PDF(1) 各解析 1 次');
        assert.equal(counters.compute, 1);
        const det = app.delegationService.getResultDetails(dlg.delegationId);
        // 人工真值：微信 100 (银行镜像去重) + 银行独立 30 + 支付宝 25 + PDF 银行 45 = 200.00 元 (20000 分)
        assert.equal(det.currencySummaries.CNY.consumptionGrossMinor, 20000, '混合材料消费真值必须恰为 200.00 元 (20000 分)');
        assert.equal(det.pendingReviewItems.length, 0);
        const fileSends = sends.filter((s) => s.kind === 'file');
        assert.equal(fileSends.length, 1);
        const outCsv = parseOutputCsvBytes(Buffer.from(fileSends[0].csvText, 'utf8'));
        assert.ok(outCsv.records.some((r) => r.raw_tx_id === 'WX_Z_01' && r.excluded === 'false'));
        assert.ok(outCsv.records.some((r) => r.raw_tx_id === 'BK_Z_01' && r.excluded === 'true'));
        assert.ok(outCsv.records.some((r) => r.raw_tx_id === 'BK_Z_02' && r.excluded === 'false'));
        assert.ok(outCsv.records.some((r) => r.raw_tx_id === '2026121122001400000000000001' && r.excluded === 'false'));
        assert.ok(outCsv.records.some((r) => r.raw_tx_id === 'PDF_INT_01' && r.sheet === 'page-1' && r.excluded === 'false'));

        // 规则版本变更后缓存正确失效，且未知回执冻结绝不盲目重发
        freezeFileReceipt = true;
        app.delegationService.registerProcessor(wrap('statement-import-v2+ledger-kernel-v2'));
        app.delegationService.addCorrection({
          delegationId: dlg.delegationId,
          correctionId: 'b3_rv_upgrade',
          action: 'apply',
          targetEventId: 'nonexistent_trigger',
          patch: {},
          by: 'owner',
        });
        clock.now += 5000; await app.scheduler.tick(clock.now);
        assert.equal(counters.parse, 4, '规则版本升级后 2 份物理材料必须重新解析，不得复用旧检查点');
        assert.equal(counters.compute, 2);
        const frozenCount = app.delegationService.db.prepare("SELECT COUNT(*) AS n FROM work_deliveries WHERE delegation_id=? AND status='unknown_frozen'").get(dlg.delegationId).n;
        assert.equal(frozenCount, 1, '缺失文件回执必须冻结为 unknown_frozen');
        const filesBeforeRetry = sends.filter((s) => s.kind === 'file').length;
        clock.now += 60_000; await app.scheduler.tick(clock.now);
        assert.equal(sends.filter((s) => s.kind === 'file').length, filesBeforeRetry, '冻结项绝不得自动重发');

        // 取消动作生效
        app.delegationService.syncWorkItemStatus(dlg.workItemId, 'cancelled', { reason: 'owner_cancelled' });
        assert.equal(app.delegationService.summary().delegations[0].status, 'cancelled');

        // 日志零原文与零敏感标识核查
        const logDir = path.join(dir, `data-${roleId}`, 'logs');
        if (fs.existsSync(logDir)) {
          for (const lf of fs.readdirSync(logDir)) {
            const logText = fs.readFileSync(path.join(logDir, lf), 'utf8');
            assert.equal(logText.includes('6222021001008899123'), false, '日志严禁出现完整银行账号');
            assert.equal(logText.includes('wx_zip_owner'), false, '日志严禁出现微信号');
            assert.equal(logText.includes('ali_zip@example.com'), false, '日志严禁出现支付宝账号');
            assert.equal(logText.includes('NUCC202612110001'), false, '日志严禁出现交易清算原文');
          }
        }
        console.log(`P2B2B_INTEGRATED_${roleId.toUpperCase()}=${JSON.stringify({ roleId, parse: counters.parse, compute: counters.compute, grossMinor: det.currencySummaries.CNY.consumptionGrossMinor, frozenCount })}`);
        app.stop();
      } finally { safeRm(dir); }
    });
  }

  console.log(`\nPHASE2B2B_B3_TESTS_PASSED=${passed} FAILED=${failed}`);
  process.exit(failed ? 1 : 0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runTests();
}
