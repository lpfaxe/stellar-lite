/**
 * Phase 2B-2A 微信支付 / 支付宝 CSV & XLSX 原始账单候选格式适配与零追问端到端验收测试
 *
 * 严格约束：
 * - 仅使用人工合成数据与隔离临时目录，不读取任何私人账单、恢复备份或正式角色数据。
 * - 所有预期金额均按整数分独立人工预设，严禁通过被测核算器生成期望值。
 * - 复用真实 createStellarLiteApp、qqWs.ingestEvent、scheduler.tick()、材料库、检查点、
 *   ledger-kernel-v2 及共享交付状态机；禁止直接调用交付函数伪造自主交付。
 * - 可直接执行本脚本运行全套 2B-2A 测试，也可 import 导出函数供 Codex 独立复核生成合成样本。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createStellarLiteApp } from '../core/app.js';
import { LEDGER_RULE_VERSION } from '../core/work/finance/ledger-kernel.js';

// ---------------- 合成样本构造工具（导出供 Codex 独立复核复用） ----------------

let _gbkMap = null;
export function encodeGb18030(text) {
  if (!_gbkMap) {
    _gbkMap = new Map();
    const td = new TextDecoder('gb18030');
    const pair = Buffer.alloc(2);
    for (let b1 = 0x81; b1 <= 0xfe; b1 += 1) {
      pair[0] = b1;
      for (let b2 = 0x40; b2 <= 0xfe; b2 += 1) {
        if (b2 === 0x7f) continue;
        pair[1] = b2;
        const ch = td.decode(pair);
        if (ch.length === 1 && ch !== '\uFFFD' && !_gbkMap.has(ch)) {
          _gbkMap.set(ch, [b1, b2]);
        }
      }
    }
  }
  const out = [];
  for (const ch of String(text || '')) {
    const code = ch.charCodeAt(0);
    if (code < 0x80) {
      out.push(code);
    } else {
      const bytes = _gbkMap.get(ch);
      if (!bytes) throw new Error(`gb18030_encode_unsupported_char: ${ch}`);
      out.push(bytes[0], bytes[1]);
    }
  }
  return Buffer.from(out);
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function buildZipBuffer(entries, { compress = true } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data || ''), 'utf8');
    const method = entry.method !== undefined ? entry.method : (compress ? 8 : 0);
    const comp = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const crc = entry.crc !== undefined ? entry.crc : crc32(raw);
    const flags = entry.flags || 0;
    const rawSize = entry.overrideRawSize !== undefined ? entry.overrideRawSize : raw.length;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(flags, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc >>> 0, 14);
    lh.writeUInt32LE(comp.length >>> 0, 18);
    lh.writeUInt32LE(rawSize >>> 0, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(flags, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc >>> 0, 16);
    ch.writeUInt32LE(comp.length >>> 0, 20);
    ch.writeUInt32LE(rawSize >>> 0, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset >>> 0, 42);
    centrals.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length >>> 0, 12);
  eocd.writeUInt32LE(offset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function xmlEsc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function colLetters(idx) {
  let n = idx + 1;
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/**
 * 构造可控合成 XLSX（支持 sharedStrings、inlineStr、稀疏列、1900/1904 日期系统、公式节点、多工作表与额外条目）
 * cell 形态：
 *  - string -> 默认进 sharedStrings
 *  - { type: 's', v } -> sharedStrings
 *  - { type: 'inlineStr', v } -> inlineStr
 *  - { type: 'n', v, s?, f? } -> numeric (可带 style index 或 formula)
 *  - null/undefined -> 跳过（构造稀疏列）
 */
export function buildSyntheticXlsx({ sheets = [], date1904 = false, extraEntries = [], extraRels = [], xmlPrefix = '' } = {}) {
  const shared = [];
  const sharedIdx = new Map();
  const intern = (str) => {
    const key = String(str);
    if (!sharedIdx.has(key)) {
      sharedIdx.set(key, shared.length);
      shared.push(key);
    }
    return sharedIdx.get(key);
  };

  const sheetFiles = [];
  const wbSheetsXml = [];
  const relsXml = [
    '<Relationship Id="rIdShared" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>',
    '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
  ];

  sheets.forEach((sh, si) => {
    const rid = `rIdSheet${si + 1}`;
    const target = `worksheets/sheet${si + 1}.xml`;
    wbSheetsXml.push(`<sheet name="${xmlEsc(sh.name || `Sheet${si + 1}`)}" sheetId="${si + 1}" r:id="${rid}"/>`);
    relsXml.push(`<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${target}"/>`);
    const rowsXml = [];
    for (const rowObj of (sh.rows || [])) {
      const rNum = rowObj.rowNum;
      const cells = rowObj.cells || [];
      const cellsXml = [];
      for (let c = 0; c < cells.length; c += 1) {
        const cell = cells[c];
        if (cell === null || cell === undefined) continue;
        const ref = `${colLetters(c)}${rNum}`;
        if (typeof cell === 'string') {
          const idx = intern(cell);
          cellsXml.push(`<c r="${ref}" t="s"><v>${idx}</v></c>`);
        } else if (cell.type === 'inlineStr') {
          cellsXml.push(`<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(cell.v)}</t></is></c>`);
        } else if (cell.type === 's') {
          const idx = intern(cell.v);
          cellsXml.push(`<c r="${ref}" t="s"><v>${idx}</v></c>`);
        } else if (cell.type === 'n') {
          const sAttr = cell.s !== undefined ? ` s="${cell.s}"` : '';
          const fNode = cell.f ? `<f>${xmlEsc(cell.f)}</f>` : '';
          const vNode = cell.v !== undefined ? `<v>${xmlEsc(cell.v)}</v>` : '';
          cellsXml.push(`<c r="${ref}" t="n"${sAttr}>${fNode}${vNode}</c>`);
        } else if (cell.type === 'str') {
          const fNode = cell.f ? `<f>${xmlEsc(cell.f)}</f>` : '';
          cellsXml.push(`<c r="${ref}" t="str">${fNode}<v>${xmlEsc(cell.v)}</v></c>`);
        }
      }
      rowsXml.push(`<row r="${rNum}">${cellsXml.join('')}</row>`);
    }
    const wsXml = `${xmlPrefix}<?xml version="1.0" encoding="UTF-8"?>`
      + `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml.join('')}</sheetData></worksheet>`;
    sheetFiles.push({ name: `xl/${target}`, data: wsXml });
  });

  for (const er of extraRels) relsXml.push(er);

  const wbXml = `<?xml version="1.0" encoding="UTF-8"?>`
    + `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`
    + `<workbookPr date1904="${date1904 ? '1' : '0'}"/>`
    + `<sheets>${wbSheetsXml.join('')}</sheets></workbook>`;
  const wbRels = `<?xml version="1.0" encoding="UTF-8"?>`
    + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relsXml.join('')}</Relationships>`;
  const ssXml = `<?xml version="1.0" encoding="UTF-8"?>`
    + `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">`
    + shared.map((s) => `<si><t xml:space="preserve">${xmlEsc(s)}</t></si>`).join('')
    + `</sst>`;
  // style index 0 = General, 1 = built-in numFmtId 22 (m/d/yy h:mm), 2 = custom numFmtId 164 (yyyy-mm-dd hh:mm:ss)
  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>`
    + `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
    + `<numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/></numFmts>`
    + `<cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="22" applyNumberFormat="1"/><xf numFmtId="164" applyNumberFormat="1"/></cellXfs>`
    + `</styleSheet>`;

  return buildZipBuffer([
    { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
    { name: 'xl/workbook.xml', data: wbXml },
    { name: 'xl/_rels/workbook.xml.rels', data: wbRels },
    { name: 'xl/sharedStrings.xml', data: ssXml },
    { name: 'xl/styles.xml', data: stylesXml },
    ...sheetFiles,
    ...extraEntries,
  ]);
}

/**
 * 独立人工预设的主验收双平台合成样本（WeChat XLSX + Alipay GB18030 CSV）
 * 手算真值（全部单位：整数分 CNY）：
 * - incomeMinor: 120000 (WX_INC_1) + 8888 (ALI_INC_1) = 128888 (1288.88 CNY)
 * - consumptionGrossMinor: 3850 + 20000 + 2500 + 2500 + 150 + 1800 + 32000 = 62800 (628.00 CNY)
 * - refundsAppliedMinor: 4550 (WX_REF_2A) + 12000 (ALI_REF_2) = 16550 (165.50 CNY)
 * - refundPendingMinor: 0
 * - consumptionAfterVerifiedRefundsMinor: 62800 - 16550 = 46250 (462.50 CNY)
 * - cashflow: inflow 145438, outflow 62800, net 82638 (826.38 CNY)
 * - duplicates excluded: 2 (WX_EXP_1 dup + ALI_EXP_1 dup)
 * - non-settled excluded: 2 (WX_FAIL_1 6800 + ALI_CLOSED_1 9900)
 * - active rows: 11; pendingReviewItems: 0; approvalStatus: 'reconciled_ready'
 */
export const MAIN_SCENARIO_EXPECTED = Object.freeze({
  currency: 'CNY',
  incomeMinor: 128888,
  expenseGrossMinor: 62800,
  consumptionGrossMinor: 62800,
  refundInflowMinor: 16550,
  refundsAppliedMinor: 16550,
  refundPendingMinor: 0,
  consumptionAfterVerifiedRefundsMinor: 46250,
  inflowMinor: 145438,
  outflowMinor: 62800,
  netCashflowMinor: 82638,
  activeRowCount: 11,
  duplicateExcludedCount: 2,
  nonSettledExcludedCount: 2,
  pendingReviewCount: 0,
  approvalStatus: 'reconciled_ready',
});

export function buildMainScenarioSamples() {
  // 2026-12-01 09:15:00 in Excel 1900 date serial:
  // Days from 1899-12-30 to 2026-12-01 = 46357; 09:15:00 = (9*3600 + 15*60) / 86400 = 0.3854166666666667
  const serial20261201_0915 = 46357 + (9 * 3600 + 15 * 60) / 86400;

  const wechatXlsx = buildSyntheticXlsx({
    date1904: false,
    sheets: [
      {
        name: '说明',
        rows: [
          { rowNum: 1, cells: ['微信支付个人账单导出说明（合成样本）'] },
          { rowNum: 2, cells: ['本页仅作说明，无交易明细。'] },
        ],
      },
      {
        name: '账单明细',
        rows: [
          { rowNum: 1, cells: ['微信支付账单明细'] },
          { rowNum: 2, cells: ['微信号：[synth_wx_owner_01]'] },
          { rowNum: 3, cells: ['微信昵称：[SynthOwner_WX]'] },
          { rowNum: 4, cells: ['起始时间：[2026-12-01 00:00:00] 终止时间：[2026-12-15 23:59:59]'] },
          { rowNum: 5, cells: ['----------------------微信支付账单明细列表--------------------'] },
          { rowNum: 6, cells: ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)', '支付方式', '当前状态', '交易单号', '商户单号', '备注'] },
          // Row 7: WX_EXP_1 (Excel serial date + sharedStrings + 28位文本流水号 + 稀疏空备注)
          { rowNum: 7, cells: [{ type: 'n', v: serial20261201_0915, s: 2 }, '商户消费', '合成咖啡馆', '拿铁咖啡', '支出', '¥38.50', '招商银行信用卡(6222)', '支付成功', { type: 'inlineStr', v: '\t4200002100202612019000000001' }, 'MCH_WX_001', null] },
          // Row 8: WX_EXP_2 (含部分退款状态 + 嵌入逗号与换行)
          { rowNum: 8, cells: ['2026-12-02 12:30:00', '商户消费', '合成超市', { type: 'inlineStr', v: '日用品,含税\n第二行明细' }, '支出', '¥200.00', '零钱', '已部分退款', '4200002100202612029000000002', 'MCH_WX_002', '原单含退款状态'] },
          // Row 9: WX_REF_2A (独立部分退款流水，同账户同商户通过唯一商户单号 MCH_WX_002 关联原单)
          { rowNum: 9, cells: ['2026-12-02 15:00:00', '商户消费退款', '合成超市', '退款-日用品', '收入', '¥45.50', '零钱', '已全额退款', '4200002100202612029000000003', 'MCH_WX_002', '/'] },
          // Row 10: WX_EXP_1 完全重复行（同强账号同号同内容应自动幂等去重）
          { rowNum: 10, cells: ['2026-12-01 09:15:00', '商户消费', '合成咖啡馆', '拿铁咖啡', '支出', '¥38.50', '招商银行信用卡(6222)', '支付成功', '4200002100202612019000000001', 'MCH_WX_001', '/'] },
          // Row 11 & 12: 同日同额同商户不同订单号 -> 均必须保留
          { rowNum: 11, cells: ['2026-12-03 18:00:00', '扫二维码付款', '合成面馆', '牛肉面', '支出', '¥25.00', '零钱', '支付成功', '4200002100202612039000000004', 'MCH_WX_004', '/'] },
          { rowNum: 12, cells: ['2026-12-03 18:00:00', '扫二维码付款', '合成面馆', '牛肉面', '支出', '¥25.00', '零钱', '支付成功', '4200002100202612039000000005', 'MCH_WX_005', '/'] },
          // Row 13: 收入（转账收款）
          { rowNum: 13, cells: ['2026-12-04 10:00:00', '转账', '合成好友甲', '稿费结算', '收入', '¥1200.00', '零钱', '已收钱', '4200002100202612049000000006', '/', '/'] },
          // Row 14: 失败交易（明确排除，不计消费）
          { rowNum: 14, cells: ['2026-12-05 11:00:00', '商户消费', '合成影院', '电影票', '支出', '¥68.00', '零钱', '支付失败', '4200002100202612059000000007', 'MCH_WX_007', '/'] },
          // Row 15: 手续费（归入消费费用）
          { rowNum: 15, cells: ['2026-12-06 09:00:00', '提现手续费', '微信支付', '零钱提现手续费', '支出', '¥1.50', '零钱', '支付成功', '4200002100202612069000000008', '/', '/'] },
        ],
      },
    ],
  });

  const alipayCsvText = [
    '支付宝交易记录明细查询',
    '账号:[synth_owner@example.com]',
    '起始日期:[2026-12-01 00:00:00] 终止日期:[2026-12-15 23:59:59]',
    '------------------------------------------------------------------------------------',
    '交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注',
    '2026-12-07 08:30:00,餐饮美食,合成早餐店,shop@example.com,"豆浆,油条\n打包",支出,18.00,余额宝,交易成功,2026120722001412345678900001\t,MCH_ALI_001\t,"=SUM(1,1)"',
    '2026-12-08 14:20:00,服饰装扮,合成服饰旗舰店,cloth@example.com,冬装外套,支出,320.00,花呗,交易成功,2026120822001412345678900002\t,MCH_ALI_002\t,',
    '2026-12-09 10:10:00,退款,合成服饰旗舰店,cloth@example.com,退款-冬装外套,不计收支,120.00,花呗,退款成功,2026120822001412345678900002_2026120901\t,MCH_ALI_002\t,',
    '2026-12-07 08:30:00,餐饮美食,合成早餐店,shop@example.com,"豆浆,油条\n打包",支出,18.00,余额宝,交易成功,2026120722001412345678900001\t,MCH_ALI_001\t,"=SUM(1,1)"',
    '2026-12-10 16:00:00,红包,合成好友乙,friend@example.com,生日红包,收入,88.88,余额,交易成功,2026121022001412345678900003\t,/,\t',
    '2026-12-11 19:00:00,日用百货,合成书店,book@example.com,未付款订单,不计收支,99.00,,交易关闭,2026121122001412345678900004\t,MCH_ALI_004\t,',
    '------------------------------------------------------------------------------------',
    '共6笔记录',
    '已收入:1笔 88.88元',
    '导出时间:[2026-12-16 09:00:00]',
  ].join('\r\n');

  const alipayGbkCsv = encodeGb18030(alipayCsvText);

  return {
    wechatXlsx,
    alipayGbkCsv,
    wechatFilename: 'export_01.xlsx',   // 故意使用无平台关键词文件名，验证按内容识别
    alipayFilename: 'export_02.csv',    // 故意使用 GBK + 无关键词文件名
  };
}

// ---------------- 测试执行器 ----------------

async function runTests() {
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      passed += 1;
      console.log(`[PASS] ${name}`);
    } catch (err) {
      failed += 1;
      console.error(`[FAIL] ${name}: ${err?.stack || err?.message || err}`);
    }
  }

  function makeTmp(tag) {
    return fs.mkdtempSync(path.join(os.tmpdir(), `stellar-p2b2a-${tag}-`));
  }

  function safeRm(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  }

  function makeCfg({ roleId = 'vela', ownerQQ = '100001', enabled = true } = {}) {
    return {
      characterId: roleId,
      ownerQQ,
      selfName: roleId === 'cetus' ? 'Cetus' : 'Vela',
      snowluma: { enabled: true, targetUin: roleId === 'cetus' ? '200002' : '200001' },
      qq: { enabled: true, debounceMs: 0, allowAllWhenEmpty: false, allowPrivates: [], allowGroups: [] },
      autonomy: { enabled: false, quietHours: ['23:30', '08:30'] },
      coordinator: { enabled: false, dryRun: true },
      work: {
        enabled: true,
        maxRunsPerDay: 6,
        delegation: { enabled, stagingTtlMs: 3600_000, maxSendAttempts: 3, retryBackoffMs: 5_000 },
      },
      memory: { worker: false, model: false },
      inbox: { enabled: false },
      proactive: { enabled: false },
      life: { enabled: false },
      model: { provider: 'mock', model: 'mock', apiKey: 'test-only-placeholder' },
    };
  }

  function makeIsolatedApp(dir, { roleId = 'vela', ownerQQ = '100001', enabled = true, clock, onebotMock } = {}) {
    const dataDir = path.join(dir, `data-${roleId}`);
    fs.mkdirSync(path.join(dataDir, 'state'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'work'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(makeCfg({ roleId, ownerQQ, enabled }), null, 2));
    const app = createStellarLiteApp({ dataDir });
    if (onebotMock) {
      app.onebot.sendPrivateMsg = onebotMock.sendPrivateMsg;
      app.onebot.uploadPrivateFile = onebotMock.uploadPrivateFile;
      app.onebot.getPrivateFileUrl = onebotMock.getPrivateFileUrl;
    }
    if (clock && app.delegationService) {
      app.delegationService.now = () => clock.now;
    }
    return app;
  }

  // 动态加载目标适配器，使基线阶段可清晰暴露缺失/失败而不是直接语法崩溃
  let walletMod = null;
  let walletLoadErr = null;
  try {
    walletMod = await import('../core/work/finance/wallet-adapter.js');
  } catch (err) {
    walletLoadErr = err;
  }

  function requireWalletMod() {
    if (!walletMod) {
      throw new Error(`wallet-adapter_not_available: ${walletLoadErr?.message || 'missing'}`);
    }
    return walletMod;
  }

  // 解析输出 CSV 工具（独立最小 RFC4180 解析器，用于真读生成的 CSV 字节）
  function parseOutputCsvBytes(buf) {
    const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
    const rows = [];
    let row = [];
    let field = '';
    let inQ = false;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (inQ) {
        if (ch === '"') {
          if (text[i + 1] === '"') { field += '"'; i += 1; }
          else inQ = false;
        } else field += ch;
      } else if (ch === '"') inQ = true;
      else if (ch === ',') { row.push(field); field = ''; }
      else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && text[i + 1] === '\n') i += 1;
        row.push(field);
        if (row.some((c) => c !== '')) rows.push(row);
        row = [];
        field = '';
      } else field += ch;
    }
    if (field.length || row.length) {
      row.push(field);
      if (row.some((c) => c !== '')) rows.push(row);
    }
    const header = rows[0] || [];
    return {
      header,
      records: rows.slice(1).map((r) => {
        const obj = {};
        header.forEach((h, i) => { obj[h] = r[i] ?? ''; });
        return obj;
      }),
    };
  }

  // ---------------------------------------------------------------------------
  // Test 1: 四组候选格式（WeChat CSV UTF-8/BOM + WeChat XLSX + Alipay GBK CSV + Alipay XLSX 1904/VariantB）
  //         以及错名、乱序、引号逗号嵌入换行、多工作表、公式注入防护、负金额保留
  // ---------------------------------------------------------------------------
  await test('2B2A-1: 两平台×CSV/XLSX四组候选格式、错名、乱序确定性、嵌入换行、多表与公式注入防护', async () => {
    const { createWalletLedgerProcessor, parseWalletStatement, WALLET_RULE_VERSION, WALLET_CANDIDATE_FORMATS } = requireWalletMod();
    assert.ok(WALLET_RULE_VERSION.includes(LEDGER_RULE_VERSION), '规则版本必须包含核算内核版本');
    assert.ok(WALLET_CANDIDATE_FORMATS?.wechat?.status === 'candidate_unverified_real_export');
    assert.ok(WALLET_CANDIDATE_FORMATS?.alipay?.status === 'candidate_unverified_real_export');

    // 1a. WeChat UTF-8 with BOM CSV（故意命名成 wrong_name.xlsx 测按内容识别）
    const wxBomCsv = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from([
        '微信支付账单明细',
        '微信号：[fmt_user_wx_01]',
        '----------------------微信支付账单明细列表--------------------',
        '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
        '2026-12-01 10:00:00,商户消费,"商户,A","商品""1""\n换行",支出,¥50.00,零钱,支付成功,4200009999000000000000000001,MW1,+1+2',
        '2026-12-01 11:00:00,微信红包,好友B,红包,支出,¥10.00,零钱,支付成功,4200009999000000000000000002,/,@SUM(1)',
        '2026-12-01 12:00:00,微信红包,好友C,红包,收入,¥20.00,零钱,已存入零钱,4200009999000000000000000003,/,-CMD()',
      ].join('\r\n'), 'utf8'),
    ]);
    const pWxCsv = parseWalletStatement(wxBomCsv, { material: { materialId: 'm_wx_csv', filename: 'wrong_name.xlsx' } });
    assert.equal(pWxCsv.platform, 'wechat');
    assert.equal(pWxCsv.container, 'csv');
    assert.equal(pWxCsv.encoding, 'utf-8-bom');
    assert.equal(pWxCsv.rows.length, 3);
    // 嵌入换行导致第 5 行占两物理行，第 2 笔应在第 7 行
    assert.equal(pWxCsv.rows[0].rowIndex, 5);
    assert.equal(pWxCsv.rows[1].rowIndex, 7);
    assert.equal(pWxCsv.rows[2].rowIndex, 8);
    assert.equal(pWxCsv.rows[0].rawTxId, '4200009999000000000000000001');

    // 1b. Alipay Legacy Variant B XLSX with 1904 date system + 服务费（元）+ 错名成 wrong.csv
    // 2026-12-05 14:30:00 in 1904 system: days from 1904-01-01 to 2026-12-05 = 44899; 14:30 = (14*3600+30*60)/86400
    const serial1904 = 44899 + (14 * 3600 + 30 * 60) / 86400;
    const aliLegacyXlsx = buildSyntheticXlsx({
      date1904: true,
      sheets: [
        {
          name: '交易记录',
          rows: [
            { rowNum: 1, cells: ['支付宝交易记录明细查询'] },
            { rowNum: 2, cells: ['支付宝账户：fmt_user@example.com'] },
            { rowNum: 3, cells: ['交易号', '商家订单号', '交易创建时间', '付款时间', '最近修改时间', '交易来源地', '类型', '交易对方', '商品名称', '金额（元）', '收/支', '交易状态', '服务费（元）', '成功退款（元）', '备注', '资金状态'] },
            { rowNum: 4, cells: [{ type: 'inlineStr', v: '2026120522001499998888777701' }, 'MCH_L1', { type: 'n', v: serial1904, s: 2 }, null, null, '淘宝', '即时到账交易', '合成店铺', '机械键盘', '199.90', '支出', '交易成功', '2.10', '0.00', '带服务费', '已支出'] },
          ],
        },
      ],
    });
    const pAliXlsx = parseWalletStatement(aliLegacyXlsx, { material: { materialId: 'm_ali_xlsx', filename: 'wrong.csv' } });
    assert.equal(pAliXlsx.platform, 'alipay');
    assert.equal(pAliXlsx.container, 'xlsx');
    assert.equal(pAliXlsx.rows.length, 2, '主交易 199.90 与非零服务费 2.10 应分别产生独立事件');
    assert.ok(pAliXlsx.rows[0].occurredAt.startsWith('2026-12-05'), `1904 日期应解析为 2026-12-05，实际 ${pAliXlsx.rows[0].occurredAt}`);

    // 1c. 乱序行确定性 + 公式注入防护 + 正常负金额保留（测试 balance_snapshot -50.00 与公式 note）
    const proc = createWalletLedgerProcessor();
    const { wechatXlsx, alipayGbkCsv } = buildMainScenarioSamples();
    const p1 = await proc.parseMaterial({ material: { materialId: 'm1', contentSha256: 'h1' }, rawBytes: wechatXlsx });
    const p2 = await proc.parseMaterial({ material: { materialId: 'm2', contentSha256: 'h2' }, rawBytes: alipayGbkCsv });
    const rA = await proc.computeResult({
      parsedMaterials: [
        { materialId: 'm1', contentSha256: 'h1', output: p1 },
        { materialId: 'm2', contentSha256: 'h2', output: p2 },
      ],
      corrections: [],
    });
    const p2Rev = { ...p2, rows: [...p2.rows].reverse() };
    const rB = await proc.computeResult({
      parsedMaterials: [
        { materialId: 'm2', contentSha256: 'h2', output: p2Rev },
        { materialId: 'm1', contentSha256: 'h1', output: p1 },
      ],
      corrections: [],
    });
    assert.equal(rA.fileBytes.equals(rB.fileBytes), true, '换序输入生成的 CSV 必须字节级完全一致');
    assert.equal(rA.summaryText, rB.summaryText);

    // 校验主样本独立手算金额
    const cny = rA.currencySummaries.CNY;
    assert.equal(cny.incomeMinor, MAIN_SCENARIO_EXPECTED.incomeMinor);
    assert.equal(cny.consumptionGrossMinor, MAIN_SCENARIO_EXPECTED.consumptionGrossMinor);
    assert.equal(cny.refundsAppliedMinor, MAIN_SCENARIO_EXPECTED.refundsAppliedMinor);
    assert.equal(cny.refundPendingMinor, MAIN_SCENARIO_EXPECTED.refundPendingMinor);
    assert.equal(cny.consumptionAfterVerifiedRefundsMinor, MAIN_SCENARIO_EXPECTED.consumptionAfterVerifiedRefundsMinor);
    assert.equal(cny.cashflow.netCashflowMinor, MAIN_SCENARIO_EXPECTED.netCashflowMinor);
    assert.equal(rA.approvalStatus, MAIN_SCENARIO_EXPECTED.approvalStatus);

    // 校验 CSV 公式注入已被单引号转义，同时普通数值列不被破坏
    const parsedOut = parseOutputCsvBytes(rA.fileBytes);
    const aliExp1 = parsedOut.records.find((r) => r.raw_tx_id === '2026120722001412345678900001');
    assert.ok(aliExp1, '主样本 ALI_EXP_1 必须出现在输出 CSV');
    assert.equal(aliExp1.note, "'=SUM(1,1)", '以 = 开头的文本必须做电子表格公式注入转义');
    assert.equal(aliExp1.amount_minor, '1800');

    // 验证公式注入 + 正常负金额保留（通过 balance_snapshot -5000 分）
    const rNeg = await proc.computeResult({
      parsedMaterials: [
        { materialId: 'mwx', contentSha256: 'hwx', output: pWxCsv },
      ],
      corrections: [],
    });
    const outNeg = parseOutputCsvBytes(rNeg.fileBytes);
    assert.equal(outNeg.records.find((r) => r.raw_tx_id === '4200009999000000000000000001').note, "'+1+2");
    assert.equal(outNeg.records.find((r) => r.raw_tx_id === '4200009999000000000000000002').note, "'@SUM(1)");
    assert.equal(outNeg.records.find((r) => r.raw_tx_id === '4200009999000000000000000003').note, "'-CMD()");
    // 校验导出函数保留正常负数值（如净现金流或负余额）
    const { csvCellSafe } = walletMod;
    assert.equal(csvCellSafe(-12345, { numeric: true }), '-12345');
    assert.equal(csvCellSafe('-12.34', { numeric: true }), '-12.34');
    assert.equal(csvCellSafe('=1+1'), "'=1+1");
  });

  // ---------------------------------------------------------------------------
  // Test 2: 安全与异常文件拦截（PDF/OLE2加密/宏/外链/XXE/路径穿越/ZipBomb/公式单元格/乱码/未闭合引号/无有效行）
  // ---------------------------------------------------------------------------
  await test('2B2A-2: 安全红线与异常容器拦截（加密/宏/外链/XXE/路径穿越/解压炸弹/公式/乱码/无有效行）', async () => {
    const { parseWalletStatement, createWalletLedgerProcessor } = requireWalletMod();

    // PDF
    assert.throws(() => parseWalletStatement(Buffer.from('%PDF-1.7\nfake')), /unsupported_format_pdf/);
    // 通用 ZIP
    const genericZip = buildZipBuffer([{ name: 'readme.txt', data: 'hello' }]);
    assert.throws(() => parseWalletStatement(genericZip), /unsupported_format_zip/);
    // 加密 OLE2 (EncryptedPackage)
    const ole2Enc = Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.from('EncryptedPackage', 'utf16le'),
    ]);
    assert.throws(() => parseWalletStatement(ole2Enc), /encrypted_xlsx_unsupported/);
    // 普通老式 OLE2 (.xls)
    const ole2Xls = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(64)]);
    assert.throws(() => parseWalletStatement(ole2Xls), /unsupported_format_ole2/);
    // 加密 ZIP 标志 (gpFlag & 1)
    const encZip = buildZipBuffer([{ name: 'xl/workbook.xml', data: '<workbook/>', flags: 1 }]);
    assert.throws(() => parseWalletStatement(encZip), /encrypted_zip_unsupported/);
    // 路径穿越
    const traversalZip = buildZipBuffer([{ name: '../evil.xml', data: 'x' }, { name: 'xl/workbook.xml', data: '<workbook/>' }]);
    assert.throws(() => parseWalletStatement(traversalZip), /zip_path_traversal/);
    // 宏 vbaProject.bin
    const macroXlsx = buildSyntheticXlsx({
      sheets: [{ name: 'Sheet1', rows: [{ rowNum: 1, cells: ['微信支付账单明细'] }] }],
      extraEntries: [{ name: 'xl/vbaProject.bin', data: Buffer.from('FAKE_MACRO') }],
    });
    assert.throws(() => parseWalletStatement(macroXlsx), /xlsx_macro_forbidden/);
    // 外链
    const extLinkXlsx = buildSyntheticXlsx({
      sheets: [{ name: 'Sheet1', rows: [{ rowNum: 1, cells: ['微信支付账单明细'] }] }],
      extraRels: ['<Relationship Id="rIdExt" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/externalLink" Target="https://evil.example/a.xlsx" TargetMode="External"/>'],
    });
    assert.throws(() => parseWalletStatement(extLinkXlsx), /xlsx_external_links_forbidden/);
    // XXE 外部实体
    const xxeXlsx = buildSyntheticXlsx({
      xmlPrefix: '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>',
      sheets: [{ name: 'Sheet1', rows: [{ rowNum: 1, cells: ['微信支付账单明细'] }] }],
    });
    assert.throws(() => parseWalletStatement(xxeXlsx), /xlsx_xxe_forbidden/);
    // Zip bomb / 解压体积超限
    const bombPayload = Buffer.alloc(200_000, 0x41);
    const bombXlsx = buildSyntheticXlsx({
      sheets: [{ name: 'Sheet1', rows: [{ rowNum: 1, cells: ['微信支付账单明细'] }] }],
      extraEntries: [{ name: 'xl/bloat.xml', data: bombPayload }],
    });
    assert.throws(
      () => parseWalletStatement(bombXlsx, { limits: { maxTotalUncompressedBytes: 50_000 } }),
      /zip_uncompressed_limit_exceeded|zip_compression_ratio_exceeded/,
    );
    // 公式单元格：绝不执行公式，该行进入待核（formula_cell_forbidden）
    const formulaXlsx = buildSyntheticXlsx({
      sheets: [{
        name: '账单明细',
        rows: [
          { rowNum: 1, cells: ['微信支付账单明细'] },
          { rowNum: 2, cells: ['微信昵称：[FormulaAcct]'] },
          { rowNum: 3, cells: ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)', '支付方式', '当前状态', '交易单号', '商户单号', '备注'] },
          { rowNum: 4, cells: ['2026-12-01 10:00:00', '商户消费', '正常店', '商品', '支出', '¥10.00', '零钱', '支付成功', '4200001111222233334444555501', 'M1', ''] },
          { rowNum: 5, cells: ['2026-12-01 11:00:00', '商户消费', '公式店', '商品', '支出', { type: 'n', v: '99.00', f: 'SUM(1,98)' }, '零钱', '支付成功', '4200001111222233334444555502', 'M2', ''] },
        ],
      }],
    });
    const pFormula = parseWalletStatement(formulaXlsx, { material: { materialId: 'm_f' } });
    assert.equal(pFormula.rows.length, 1);
    assert.ok(pFormula.errors.some((e) => e.code === 'formula_cell_forbidden' && e.rowIndex === 5));

    // CSV 乱码（预损坏 \uFFFD 行）与未闭合引号
    const garbledCsv = Buffer.from([
      '微信支付账单明细',
      '微信昵称：[GarbleAcct]',
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
      '2026-12-01 10:00:00,商户消费,好店,好物,支出,¥12.00,零钱,支付成功,4200001111222233334444555511,M1,',
      '2026-12-01 11:00:00,商户消费,坏店,物,支出,¥\uFFFD5.00,零钱,支付成功,4200001111222233334444555512,M2,',
    ].join('\n'), 'utf8');
    const pGarbled = parseWalletStatement(garbledCsv, { material: { materialId: 'm_g' } });
    assert.equal(pGarbled.rows.length, 1);
    assert.ok(pGarbled.errors.some((e) => e.code === 'garbled_row_encoding' && e.rowIndex === 5));

    const badQuoteCsv = Buffer.from([
      '微信支付账单明细',
      '微信昵称：[QuoteAcct]',
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
      '2026-12-01 10:00:00,商户消费,"未闭合引号,商品,支出,¥10.00,零钱,支付成功,4200001111222233334444555521,M1,',
    ].join('\n'), 'utf8');
    assert.throws(() => parseWalletStatement(badQuoteCsv), /csv_unterminated_quote/);

    // 无有效交易行 -> parseMaterial 拒绝作为有效账单（no_valid_rows）
    const emptyBillCsv = Buffer.from([
      '微信支付账单明细',
      '微信昵称：[EmptyAcct]',
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
    ].join('\n'), 'utf8');
    const proc = createWalletLedgerProcessor();
    await assert.rejects(
      () => proc.parseMaterial({ material: { materialId: 'm_empty', contentSha256: 'h_empty' }, rawBytes: emptyBillCsv }),
      /no_valid_rows/,
    );
  });

  // ---------------------------------------------------------------------------
  // Test 3: 长交易号精度丢失待核、同号不同账户隔离、账户证据不足不归默认账户、特殊状态与交易语义
  // ---------------------------------------------------------------------------
  await test('2B2A-3: 长交易号精度丢失待核、跨账户隔离、不明账户不强配、充值/提现/处理中/未知状态语义', async () => {
    const { createWalletLedgerProcessor } = requireWalletMod();
    const proc = createWalletLedgerProcessor();

    // 3a. 长 ID 数值精度丢失（XLSX numeric cell 28位 / CSV 科学计数法）-> 待核 tx_id_precision_lost，不得当可靠 ID 去重
    const precXlsx = buildSyntheticXlsx({
      sheets: [{
        name: '账单明细',
        rows: [
          { rowNum: 1, cells: ['微信支付账单明细'] },
          { rowNum: 2, cells: ['微信昵称：[PrecUser]'] },
          { rowNum: 3, cells: ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)', '支付方式', '当前状态', '交易单号', '商户单号', '备注'] },
          { rowNum: 4, cells: ['2026-12-01 10:00:00', '商户消费', '店A', '物A', '支出', '¥30.00', '零钱', '支付成功', { type: 'n', v: '4.2000021E+27' }, 'MP1', ''] },
          { rowNum: 5, cells: ['2026-12-01 10:05:00', '商户消费', '店B', '物B', '支出', '¥40.00', '零钱', '支付成功', { type: 'n', v: '4200002100000000000000000000' }, 'MP2', ''] },
        ],
      }],
    });
    const pPrec = await proc.parseMaterial({ material: { materialId: 'm_prec', contentSha256: 'h_prec' }, rawBytes: precXlsx });
    const rPrec = await proc.computeResult({ parsedMaterials: [{ materialId: 'm_prec', contentSha256: 'h_prec', output: pPrec }], corrections: [] });
    assert.equal(rPrec.approvalStatus, 'provisional_pending_review');
    assert.equal(rPrec.pendingReviewItems.filter((x) => x.kind === 'tx_id_precision_lost').length, 2, '两条精度丢失长流水号均须入待核');
    // 两笔都保留，不被合并（3000 + 4000 = 7000）
    assert.equal(rPrec.currencySummaries.CNY.consumptionAfterVerifiedRefundsMinor, 7000);

    // 3b. 同号不同强账户不合并 + 跨账户退款隔离
    const acctA = Buffer.from([
      '微信支付账单明细',
      '微信号：[wx_account_a]',
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
      '2026-12-02 10:00:00,商户消费,店X,商品X,支出,¥100.00,零钱,支付成功,4200000000000000000000000999,M_SHARED,',
    ].join('\n'), 'utf8');
    const acctB = Buffer.from([
      '微信支付账单明细',
      '微信号：[wx_account_b]',
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
      '2026-12-02 10:00:00,商户消费,店X,商品X,支出,¥100.00,零钱,支付成功,4200000000000000000000000999,M_SHARED,',
      '2026-12-02 12:00:00,商户消费退款,店X,退款-商品X,收入,¥30.00,零钱,退款成功,4200000000000000000000001000,M_SHARED,',
    ].join('\n'), 'utf8');
    const pA = await proc.parseMaterial({ material: { materialId: 'mA', contentSha256: 'hA' }, rawBytes: acctA });
    const pB = await proc.parseMaterial({ material: { materialId: 'mB', contentSha256: 'hB' }, rawBytes: acctB });
    const rCross = await proc.computeResult({
      parsedMaterials: [
        { materialId: 'mA', contentSha256: 'hA', output: pA },
        { materialId: 'mB', contentSha256: 'hB', output: pB },
      ],
      corrections: [],
    });
    // 手算：Account_A 10000 + Account_B 10000 - Account_B refund 3000 = 17000（同号不同账户绝不合并）
    assert.equal(rCross.currencySummaries.CNY.consumptionGrossMinor, 20000);
    assert.equal(rCross.currencySummaries.CNY.refundsAppliedMinor, 3000);
    assert.equal(rCross.currencySummaries.CNY.consumptionAfterVerifiedRefundsMinor, 17000);

    // 3c. 两份均缺少账户元数据且同交易号 -> 绝不归为同一默认账户，绝不自动合并，入待核，CSV 显示 UNKNOWN
    const noAcct1 = Buffer.from([
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
      '2026-12-03 10:00:00,商户消费,匿名店,商品1,支出,¥50.00,零钱,支付成功,4200000000000000000000000777,M777,',
    ].join('\n'), 'utf8');
    const noAcct2 = Buffer.from([
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
      '2026-12-03 10:00:00,商户消费,匿名店,商品1,支出,¥50.00,零钱,支付成功,4200000000000000000000000777,M777,',
    ].join('\n'), 'utf8');
    const pU1 = await proc.parseMaterial({ material: { materialId: 'mU1', contentSha256: 'hU1' }, rawBytes: noAcct1 });
    const pU2 = await proc.parseMaterial({ material: { materialId: 'mU2', contentSha256: 'hU2' }, rawBytes: noAcct2 });
    const rUnk = await proc.computeResult({
      parsedMaterials: [
        { materialId: 'mU1', contentSha256: 'hU1', output: pU1 },
        { materialId: 'mU2', contentSha256: 'hU2', output: pU2 },
      ],
      corrections: [],
    });
    assert.equal(rUnk.approvalStatus, 'provisional_pending_review');
    assert.equal(rUnk.currencySummaries.CNY.consumptionGrossMinor, 10000, '账户证据不足时两份同号记录不得强行合并去重');
    assert.ok(rUnk.pendingReviewItems.some((x) => x.kind === 'account_identity_missing'));
    const csvUnk = parseOutputCsvBytes(rUnk.fileBytes);
    const activeUnk = csvUnk.records.filter((r) => r.event_id);
    assert.equal(activeUnk.length, 2);
    assert.ok(activeUnk.every((r) => r.account_id === 'UNKNOWN'), '不明账户不得伪造账号或写 default，必须明示 UNKNOWN');

    // 3d. 特殊交易类型：处理中、充值、提现、未知状态、币种冲突
    const specialCsv = Buffer.from([
      '微信支付账单明细',
      '微信号：[wx_special_user]',
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
      '2026-12-04 09:00:00,零钱充值,银行卡,充值,不计收支,¥500.00,工商银行(8888),充值成功,4200000000000000000000002001,/,',
      '2026-12-04 10:00:00,零钱提现,银行卡,提现,不计收支,¥200.00,零钱,提现已到账,4200000000000000000000002002,/,',
      '2026-12-04 11:00:00,商户消费,未决店,订单,支出,¥80.00,零钱,处理中,4200000000000000000000002003,M2003,',
      '2026-12-04 12:00:00,商户消费,怪态店,订单,支出,¥60.00,零钱,神秘状态XYZ,4200000000000000000000002004,M2004,',
      '2026-12-04 13:00:00,商户消费,币种冲突店,订单,支出,$15.00,零钱,支付成功,4200000000000000000000002005,M2005,',
      '2026-12-04 14:00:00,商户消费,正常店,商品,支出,¥10.00,零钱,支付成功,4200000000000000000000002006,M2006,',
    ].join('\n'), 'utf8');
    const pSp = await proc.parseMaterial({ material: { materialId: 'mSp', contentSha256: 'hSp' }, rawBytes: specialCsv });
    const rSp = await proc.computeResult({ parsedMaterials: [{ materialId: 'mSp', contentSha256: 'hSp', output: pSp }], corrections: [] });
    assert.equal(rSp.currencySummaries.CNY.consumptionAfterVerifiedRefundsMinor, 1000, '只有正常已结算 10.00 计入消费');
    assert.equal(rSp.currencySummaries.CNY.internalTransferInMinor, 50000, '充值计入 internalTransferInMinor');
    assert.equal(rSp.currencySummaries.CNY.internalTransferOutMinor, 20000, '提现计入 internalTransferOutMinor');
    assert.ok(rSp.pendingReviewItems.some((x) => x.kind === 'status_in_progress'));
    assert.ok(rSp.pendingReviewItems.some((x) => x.kind === 'status_unknown'));
    assert.ok(rSp.pendingReviewItems.some((x) => x.kind === 'currency_conflict'));
  });

  // ---------------------------------------------------------------------------
  // Test 4: 退款全边界（多次部分退款、状态+独立退款不重复冲减、仅退款状态无退款行、无父单、跨账户、超额退款）
  // ---------------------------------------------------------------------------
  await test('2B2A-4: 退款反例（多次部分退款/状态共存不重扣/缺独立退款行/无父单/跨账户/超额退款）', async () => {
    const { createWalletLedgerProcessor } = requireWalletMod();
    const proc = createWalletLedgerProcessor();

    const refundCsv = Buffer.from([
      '微信支付账单明细',
      '微信号：[wx_refund_user]',
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
      // 1. 原单 100.00（状态=已部分退款）+ 两次部分退款 20.00 & 35.00 -> 净消费 45.00（绝不重扣）
      '2026-12-01 10:00:00,商户消费,店1,鞋,支出,¥100.00,零钱,已部分退款,4200000000000000000000003001,MR_1,',
      '2026-12-01 11:00:00,商户消费退款,店1,退款1,收入,¥20.00,零钱,退款成功,4200000000000000000000003002,MR_1,',
      '2026-12-01 12:00:00,商户消费退款,店1,退款2,收入,¥35.00,零钱,退款成功,4200000000000000000000003003,MR_1,',
      // 2. 原单 80.00（状态=已全额退款）但缺少独立退款流水 -> 保留原单 80.00 + 待核 refund_status_without_refund_row
      '2026-12-02 10:00:00,商户消费,店2,帽,支出,¥80.00,零钱,已全额退款,4200000000000000000000003004,MR_2,',
      // 3. 无父单退款 25.00 -> 待核 refund_parent_missing，不冲减消费，计入现金流入
      '2026-12-03 10:00:00,商户消费退款,店3,孤儿退款,收入,¥25.00,零钱,退款成功,4200000000000000000000003005,MR_ORPHAN,',
      // 4. 超额退款：原单 50.00，退款 60.00 -> 待核 refund_exceeds_original，整组不冲减消费
      '2026-12-04 10:00:00,商户消费,店4,杯,支出,¥50.00,零钱,已全额退款,4200000000000000000000003006,MR_4,',
      '2026-12-04 11:00:00,商户消费退款,店4,超额退,收入,¥60.00,零钱,退款成功,4200000000000000000000003007,MR_4,',
    ].join('\n'), 'utf8');

    const parsed = await proc.parseMaterial({ material: { materialId: 'mRef', contentSha256: 'hRef' }, rawBytes: refundCsv });
    const res = await proc.computeResult({ parsedMaterials: [{ materialId: 'mRef', contentSha256: 'hRef', output: parsed }], corrections: [] });
    const cny = res.currencySummaries.CNY;

    // 独立手算：
    // - 总消费 = 10000 + 8000 + 5000 = 23000 分
    // - 退款流入 = 2000 + 3500 + 2500 + 6000 = 14000 分
    // - 已核实冲减退款 = 2000 + 3500 = 5500 分（仅店1两笔合法部分退款）
    // - 待核退款 = 2500 (孤儿) + 6000 (超额) = 8500 分
    // - 面向用户净消费 consumptionAfterVerifiedRefundsMinor = 23000 - 5500 = 17500 分 (175.00 CNY)
    assert.equal(cny.consumptionGrossMinor, 23000);
    assert.equal(cny.refundInflowMinor, 14000);
    assert.equal(cny.refundsAppliedMinor, 5500);
    assert.equal(cny.refundPendingMinor, 8500);
    assert.equal(cny.consumptionAfterVerifiedRefundsMinor, 17500);
    assert.equal(res.approvalStatus, 'provisional_pending_review');
    assert.ok(res.pendingReviewItems.some((x) => x.kind === 'refund_status_without_refund_row'));
    assert.ok(res.pendingReviewItems.some((x) => x.kind === 'refund_parent_missing'));
    assert.ok(res.pendingReviewItems.some((x) => x.kind === 'refund_exceeds_original'));
    assert.ok(res.summaryText.includes('175.00 CNY'), '摘要必须以 consumptionAfterVerifiedRefundsMinor 展示净消费');
  });

  // ---------------------------------------------------------------------------
  // Test 5: 主验收场景（Cetus 与 Vela 分别隔离验证！零追问完整闭环）
  // ---------------------------------------------------------------------------
  for (const roleSpec of [
    { roleId: 'cetus', ownerQQ: '100001' },
    { roleId: 'vela', ownerQQ: '100002' },
  ]) {
    await test(`2B2A-5-${roleSpec.roleId}: ${roleSpec.roleId} 主验收场景 — 双平台两文件+一次委托+零追问+重启/重复/问进度不重算不重发`, async () => {
      const { createWalletLedgerProcessor } = requireWalletMod();
      const dir = makeTmp(`main-${roleSpec.roleId}`);
      const clock = { now: new Date(2026, 11, 21, 14, 0, 0).getTime() };
      const { wechatXlsx, alipayGbkCsv, wechatFilename, alipayFilename } = buildMainScenarioSamples();

      const fileMap = new Map([
        ['f_wx_1', { bytes: wechatXlsx, name: wechatFilename, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }],
        ['f_ali_1', { bytes: alipayGbkCsv, name: alipayFilename, mimeType: 'text/csv' }],
      ]);

      const sendEvents = [];
      let msgSeq = 0;
      let fileSeq = 0;
      const makeOnebot = () => ({
        async getPrivateFileUrl(_uid, fileId) {
          const f = fileMap.get(fileId);
          if (!f) return null;
          return { url: `mock://file/${fileId}`, bytes: f.bytes, name: f.name, mimeType: f.mimeType };
        },
        async sendPrivateMsg(userId, message) {
          const text = String(message || '');
          const isResult = text.includes('[账本核算');
          sendEvents.push({
            at: clock.now,
            kind: isResult ? 'delegation_text' : 'ordinary_chat',
            userId: String(userId),
            text,
          });
          return { message_id: `${roleSpec.roleId}_m_${++msgSeq}` };
        },
        async uploadPrivateFile(userId, { file, name }) {
          const bytes = Buffer.from(String(file || '').replace(/^base64:\/\//, ''), 'base64');
          sendEvents.push({
            at: clock.now,
            kind: 'delegation_file',
            userId: String(userId),
            name,
            bytes,
          });
          return { file_id: `${roleSpec.roleId}_f_${++fileSeq}`, message_id: `${roleSpec.roleId}_fm_${fileSeq}` };
        },
      });

      const counters = { parseTotal: 0, parseByHash: {}, computeTotal: 0 };
      const makeTrackedProcessor = () => {
        const inner = createWalletLedgerProcessor();
        return {
          ruleVersion: inner.ruleVersion,
          async parseMaterial(arg) {
            counters.parseTotal += 1;
            const h = arg.material?.contentSha256 || 'unknown';
            counters.parseByHash[h] = (counters.parseByHash[h] || 0) + 1;
            return await inner.parseMaterial(arg);
          },
          async computeResult(arg) {
            counters.computeTotal += 1;
            return await inner.computeResult(arg);
          },
        };
      };

      const timeline = [];
      let app = makeIsolatedApp(dir, { roleId: roleSpec.roleId, ownerQQ: roleSpec.ownerQQ, clock, onebotMock: makeOnebot() });
      try {
        // 核实默认不自动注册处理器
        assert.equal(app.delegationService._processor, null, '正式应用工厂不得自动启用核算处理器');
        app.delegationService.registerProcessor(makeTrackedProcessor());

        // 第一轮模型只说“收到”，通过真实 qq.send 工具发出普通聊天
        app.agentLoop.run = async (sessionKey) => {
          const convKey = `private:${roleSpec.ownerQQ}`;
          const st = app.socialStore.get(convKey);
          const reply = sessionKey ? '收到，我来核对这两份账单，整理好发你。' : '收到';
          if (st?.agentToken) {
            await app.registry.execute('qq', { action: 'send', text: reply, token: st.agentToken }, { isOwner: true, conversationKey: convKey });
          }
          return { ok: true, replyText: reply };
        };

        const convKey = `private:${roleSpec.ownerQQ}`;

        // T0: 主人发送微信账单（XLSX，中性文件名）
        await app.qqWs.ingestEvent({
          key: convKey, userId: roleSpec.ownerQQ, sender: '主人', messageId: `${roleSpec.roleId}_msg_1`,
          plain: `[文件:${wechatFilename}]`,
          files: [{ name: wechatFilename, size: wechatXlsx.length, fileId: 'f_wx_1' }],
          images: [], records: [], forwardIds: [],
        });
        timeline.push({ step: 'T0_send_wechat_xlsx', at: clock.now, parseTotal: counters.parseTotal, computeTotal: counters.computeTotal });

        // T1: 主人发送支付宝账单（GBK CSV，中性文件名）
        clock.now += 15_000;
        await app.qqWs.ingestEvent({
          key: convKey, userId: roleSpec.ownerQQ, sender: '主人', messageId: `${roleSpec.roleId}_msg_2`,
          plain: `[文件:${alipayFilename}]`,
          files: [{ name: alipayFilename, size: alipayGbkCsv.length, fileId: 'f_ali_1' }],
          images: [], records: [], forwardIds: [],
        });
        timeline.push({ step: 'T1_send_alipay_gbk_csv', at: clock.now, parseTotal: counters.parseTotal, computeTotal: counters.computeTotal });

        // T2: 主人只说一次明确委托，之后零追问！
        clock.now += 15_000;
        await app.qqWs.ingestEvent({
          key: convKey, userId: roleSpec.ownerQQ, sender: '主人', messageId: `${roleSpec.roleId}_msg_3`,
          plain: '帮我核对一下这两份账单，把重复的纠正一下，整理成表格给我。',
          files: [], images: [], records: [], forwardIds: [],
        });
        timeline.push({ step: 'T2_owner_delegation_once', at: clock.now, ordinaryChats: sendEvents.filter((e) => e.kind === 'ordinary_chat').length });

        // T2b: 重复投递同一入站消息（幂等防重）
        await app.qqWs.ingestEvent({
          key: convKey, userId: roleSpec.ownerQQ, sender: '主人', messageId: `${roleSpec.roleId}_msg_3`,
          plain: '帮我核对一下这两份账单，把重复的纠正一下，整理成表格给我。',
          files: [], images: [], records: [], forwardIds: [],
        });

        // T3: 仅推进虚拟时钟 + 真实 scheduler.tick()，禁止直接调用交付函数！
        clock.now += 30_000;
        await app.scheduler.tick(clock.now);
        timeline.push({
          step: 'T3_scheduler_tick_1',
          at: clock.now,
          parseTotal: counters.parseTotal,
          computeTotal: counters.computeTotal,
          resultTexts: sendEvents.filter((e) => e.kind === 'delegation_text').length,
          resultFiles: sendEvents.filter((e) => e.kind === 'delegation_file').length,
        });

        // T4: 再次推进时钟 + tick 不得重算或重发
        clock.now += 60_000;
        await app.scheduler.tick(clock.now);
        timeline.push({
          step: 'T4_scheduler_tick_2',
          at: clock.now,
          parseTotal: counters.parseTotal,
          computeTotal: counters.computeTotal,
          resultTexts: sendEvents.filter((e) => e.kind === 'delegation_text').length,
          resultFiles: sendEvents.filter((e) => e.kind === 'delegation_file').length,
        });

        // T5: 模拟进程重启 + 主人再次询问进度（仅触发普通聊天，绝不重解析/重核算/重交付）
        app.stop();
        app = makeIsolatedApp(dir, { roleId: roleSpec.roleId, ownerQQ: roleSpec.ownerQQ, clock, onebotMock: makeOnebot() });
        app.delegationService.registerProcessor(makeTrackedProcessor());
        app.agentLoop.run = async () => {
          const st = app.socialStore.get(convKey);
          if (st?.agentToken) {
            await app.registry.execute('qq', { action: 'send', text: '已经核对完成并把汇总与表格发给你了。', token: st.agentToken }, { isOwner: true, conversationKey: convKey });
          }
          return { ok: true, replyText: '已经核对完成并把汇总与表格发给你了。' };
        };
        clock.now += 60_000;
        await app.qqWs.ingestEvent({
          key: convKey, userId: roleSpec.ownerQQ, sender: '主人', messageId: `${roleSpec.roleId}_msg_4`,
          plain: '进度怎么样了？',
          files: [], images: [], records: [], forwardIds: [],
        });
        clock.now += 30_000;
        await app.scheduler.tick(clock.now);
        timeline.push({
          step: 'T5_restart_and_ask_progress',
          at: clock.now,
          parseTotal: counters.parseTotal,
          computeTotal: counters.computeTotal,
          ordinaryChats: sendEvents.filter((e) => e.kind === 'ordinary_chat').length,
          resultTexts: sendEvents.filter((e) => e.kind === 'delegation_text').length,
          resultFiles: sendEvents.filter((e) => e.kind === 'delegation_file').length,
        });

        const sum = app.delegationService.summary();
        assert.equal(sum.delegations.length, 1, '只能存在 1 个有效委托');
        assert.equal(sum.delegations[0].status, 'delivered');
        assert.equal(sum.delegations[0].resultVersion, 1);
        assert.equal(sum.materials.length, 2, '两份不同平台账单均须登记并授权');
        assert.ok(sum.materials.every((m) => m.storageTier === 'authorized' && m.parseStatus === 'parsed'));
        assert.equal(counters.parseTotal, 2, '每份文件只能解析一次');
        assert.equal(Object.values(counters.parseByHash).every((n) => n === 1), true);
        assert.equal(counters.computeTotal, 1, '正常主场景只能核算一次');

        const resultTexts = sendEvents.filter((e) => e.kind === 'delegation_text');
        const resultFiles = sendEvents.filter((e) => e.kind === 'delegation_file');
        const ordinaryChats = sendEvents.filter((e) => e.kind === 'ordinary_chat');
        assert.equal(resultTexts.length, 1, '结果文字主动交付恰好 1 次');
        assert.equal(resultFiles.length, 1, '结果 CSV 主动交付恰好 1 次');
        assert.ok(ordinaryChats.length >= 1, '普通聊天应与结果交付明确区分计数');

        const confirmed = sum.deliveries.filter((d) => d.status === 'confirmed' && d.partKind !== 'status_notice');
        assert.equal(confirmed.length, 2, '文字与 CSV 须各有 1 次模拟确认回执');

        // 核对真实发出的文字与 CSV 字节内容
        assert.ok(resultTexts[0].text.includes('462.50 CNY'), '交付摘要必须含手算净消费 462.50 CNY');
        assert.ok(resultTexts[0].text.includes('1288.88 CNY'), '交付摘要必须含手算收入 1288.88 CNY');
        assert.ok(resultTexts[0].text.includes('165.50 CNY'), '交付摘要必须含手算已冲减退款 165.50 CNY');

        const parsedCsv = parseOutputCsvBytes(resultFiles[0].bytes);
        const activeCsvRows = parsedCsv.records.filter((r) => r.event_id);
        assert.equal(activeCsvRows.length, MAIN_SCENARIO_EXPECTED.activeRowCount);
        assert.ok(activeCsvRows.some((r) => r.source_channel === 'wechat' && r.raw_tx_id === '4200002100202612019000000001'));
        assert.ok(activeCsvRows.some((r) => r.source_channel === 'alipay' && r.raw_tx_id === '2026120722001412345678900001'));

        // 重启后受控回读结果详情并核对手算总额
        const details = app.delegationService.getResultDetails(sum.delegations[0].delegationId, 1);
        assert.equal(details.currencySummaries.CNY.incomeMinor, MAIN_SCENARIO_EXPECTED.incomeMinor);
        assert.equal(details.currencySummaries.CNY.consumptionGrossMinor, MAIN_SCENARIO_EXPECTED.consumptionGrossMinor);
        assert.equal(details.currencySummaries.CNY.refundsAppliedMinor, MAIN_SCENARIO_EXPECTED.refundsAppliedMinor);
        assert.equal(details.currencySummaries.CNY.consumptionAfterVerifiedRefundsMinor, MAIN_SCENARIO_EXPECTED.consumptionAfterVerifiedRefundsMinor);
        assert.equal(details.currencySummaries.CNY.refundPendingMinor, 0);

        // 验证加密隔离：SQLite 与 vault 中绝无明文商户名
        assert.equal(app.workLedger.db.prepare("SELECT count(*) n FROM work_checkpoints WHERE instr(output_json,'合成咖啡馆')>0").get().n, 0);
        assert.equal(app.workLedger.db.prepare("SELECT count(*) n FROM work_result_versions WHERE instr(table_json,'合成咖啡馆')>0").get().n, 0);

        console.log(`P2B2A_MAIN_TIMELINE_${roleSpec.roleId.toUpperCase()}=` + JSON.stringify({
          roleId: roleSpec.roleId,
          delegations: sum.delegations.length,
          materials: sum.materials.length,
          parseTotal: counters.parseTotal,
          computeTotal: counters.computeTotal,
          resultVersion: sum.delegations[0].resultVersion,
          ordinaryChatSends: ordinaryChats.length,
          resultTextSends: resultTexts.length,
          resultFileSends: resultFiles.length,
          confirmedReceipts: confirmed.length,
          csvBytes: resultFiles[0].bytes.length,
          timeline,
        }));
      } finally {
        try { app.stop(); } catch {}
        safeRm(dir);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Test 6: 缺件（期待两份仅到一份）-> 拒绝伪装完整 -> 补件复用检查点 -> 仅核算交付一次
  //         + 同文件重复发送两份（不足两份独立材料）+ 第二份损坏后补交 + 规则升级失效缓存 + 文件回执不明冻结
  // ---------------------------------------------------------------------------
  await test('2B2A-6: 缺件阻断与补件复用检查点、重复文件不足两份、第二份损坏补交、规则升级清缓存与文件回执不明冻结', async () => {
    const { createWalletLedgerProcessor } = requireWalletMod();
    const dir = makeTmp('workflow-edges');
    const clock = { now: new Date(2026, 11, 21, 15, 0, 0).getTime() };
    const { wechatXlsx, alipayGbkCsv, wechatFilename, alipayFilename } = buildMainScenarioSamples();
    const badAlipay = Buffer.from('%PDF-1.7\nNOT_A_BILL', 'utf8');

    const fileMap = new Map([
      ['wx1', { bytes: wechatXlsx, name: wechatFilename }],
      ['wx1_dup', { bytes: wechatXlsx, name: 'wechat_copy.xlsx' }],
      ['ali_ok', { bytes: alipayGbkCsv, name: alipayFilename }],
      ['ali_bad', { bytes: badAlipay, name: 'alipay_bad.csv' }],
      ['ali_fixed', { bytes: alipayGbkCsv, name: 'alipay_bad.csv' }],
    ]);

    let uncertainFileReceipt = false;
    const sends = [];
    const onebot = {
      async getPrivateFileUrl(_uid, fileId) {
        const f = fileMap.get(fileId);
        return f ? { url: `mock://f/${fileId}`, bytes: f.bytes, name: f.name } : null;
      },
      async sendPrivateMsg(_uid, message) {
        sends.push({ kind: 'text', text: String(message || '') });
        return { message_id: `w_t_${sends.length}` };
      },
      async uploadPrivateFile(_uid, { file, name }) {
        sends.push({ kind: 'file', name, bytes: Buffer.from(String(file || '').replace(/^base64:\/\//, ''), 'base64') });
        if (uncertainFileReceipt) {
          return {}; // 回执缺失/不确定
        }
        return { file_id: `w_f_${sends.length}` };
      },
    };

    const counters = { parseTotal: 0, parseByHash: {}, computeTotal: 0 };
    const wrapProc = (opts = {}) => {
      const inner = createWalletLedgerProcessor(opts);
      return {
        ruleVersion: inner.ruleVersion,
        async parseMaterial(arg) {
          counters.parseTotal += 1;
          const h = arg.material?.contentSha256 || 'x';
          counters.parseByHash[h] = (counters.parseByHash[h] || 0) + 1;
          return await inner.parseMaterial(arg);
        },
        async computeResult(arg) {
          counters.computeTotal += 1;
          return await inner.computeResult(arg);
        },
      };
    };

    const app = makeIsolatedApp(dir, { roleId: 'vela', ownerQQ: '100001', clock, onebotMock: onebot });
    try {
      app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });
      app.delegationService.registerProcessor(wrapProc());

      // 6a. 期待两份仅到一份：发微信账单 -> 委托“帮我核对一下这两份账单，把重复的纠正一下，整理成表格给我。”
      await app.qqWs.ingestEvent({
        key: 'private:100001', userId: '100001', sender: '主人', messageId: 'g_m1',
        plain: `[文件:${wechatFilename}]`, files: [{ name: wechatFilename, fileId: 'wx1' }],
        images: [], records: [], forwardIds: [],
      });
      await app.qqWs.ingestEvent({
        key: 'private:100001', userId: '100001', sender: '主人', messageId: 'g_m2',
        plain: '帮我核对一下这两份账单，把重复的纠正一下，整理成表格给我。',
        files: [], images: [], records: [], forwardIds: [],
      });
      clock.now += 10_000;
      await app.scheduler.tick(clock.now);

      let sum = app.delegationService.summary();
      assert.equal(sum.delegations[0].status, 'needs_materials', '期待两份仅到一份时绝不得伪装完整核算成功');
      assert.equal(counters.parseTotal, 1, '已到的第 1 份应先完成解析并落检查点');
      assert.equal(counters.computeTotal, 0, '缺件不得执行核算');
      assert.equal(sends.filter((s) => s.kind === 'file').length, 0, '缺件不得发结果文件');
      assert.equal(sum.deliveries.filter((d) => d.partKind === 'status_notice' && d.status === 'confirmed').length, 1);

      // 补交完全相同的第 1 份副本（内容哈希一致）-> 仍只有 1 份独立材料，不得伪装两份完成！
      clock.now += 10_000;
      await app.qqWs.ingestEvent({
        key: 'private:100001', userId: '100001', sender: '主人', messageId: 'g_m2_dup',
        plain: '[文件:wechat_copy.xlsx]', files: [{ name: 'wechat_copy.xlsx', fileId: 'wx1_dup' }],
        images: [], records: [], forwardIds: [],
      });
      clock.now += 10_000;
      await app.scheduler.tick(clock.now);
      assert.equal(app.delegationService.summary().delegations[0].status, 'needs_materials', '重复发送同一文件仍不足两份独立材料');
      assert.equal(counters.parseTotal, 1, '同内容副本必须复用解析检查点不重解析');
      assert.equal(counters.computeTotal, 0);

      // 真正补交第 2 份支付宝账单 -> 复用微信解析检查点（不重解析微信！），仅解析支付宝 1 次，核算 1 次并交付
      clock.now += 10_000;
      await app.qqWs.ingestEvent({
        key: 'private:100001', userId: '100001', sender: '主人', messageId: 'g_m3',
        plain: `[文件:${alipayFilename}]`, files: [{ name: alipayFilename, fileId: 'ali_ok' }],
        images: [], records: [], forwardIds: [],
      });
      clock.now += 10_000;
      await app.scheduler.tick(clock.now);
      sum = app.delegationService.summary();
      assert.equal(sum.delegations[0].status, 'delivered');
      assert.equal(counters.parseTotal, 2, '补件后必须复用第 1 份解析检查点，总解析数恰为 2');
      assert.equal(counters.computeTotal, 1);
      assert.equal(sends.filter((s) => s.kind === 'file').length, 1);

      // 6b. 规则版本升级：wallet-parser-v3 → wallet-parser-v4，缓存跨版本不得误用
      const dlg1Id = sum.delegations[0].delegationId;
      app.delegationService.registerProcessor(wrapProc({ parserVersion: 'wallet-parser-v4' }));
      app.delegationService.addCorrection({
        delegationId: dlg1Id,
        correctionId: 'rv_upgrade_c1',
        action: 'apply',
        targetEventId: 'nonexistent_trigger_recompute',
        patch: {},
        by: 'owner',
      });
      clock.now += 10_000;
      await app.scheduler.tick(clock.now);
      assert.equal(counters.parseTotal, 4, '规则版本升级后两份文件必须按新版本重新解析，不得复用旧版本解析缓存');
      assert.equal(counters.computeTotal, 2, '规则版本升级后必须重新核算生成 v2');
      assert.equal(app.delegationService.getResultDetails(dlg1Id, 2).ruleVersion, `wallet-parser-v4+${LEDGER_RULE_VERSION}`);

      // 6c. 第二份损坏 -> 阻断不交付 -> 同名补交正常文件复用第 1 份检查点 -> 遇文件回执不明冻结不盲目重发
      app.delegationService.registerProcessor(wrapProc());
      const parseBefore6c = counters.parseTotal;
      const computeBefore6c = counters.computeTotal;
      clock.now += 10_000;
      await app.qqWs.ingestEvent({
        key: 'private:100001', userId: '100001', sender: '主人', messageId: 'g2_m1',
        plain: `[文件:${wechatFilename}]`, files: [{ name: wechatFilename, fileId: 'wx1' }],
        images: [], records: [], forwardIds: [],
      });
      await app.qqWs.ingestEvent({
        key: 'private:100001', userId: '100001', sender: '主人', messageId: 'g2_m2',
        plain: '[文件:alipay_bad.csv]', files: [{ name: 'alipay_bad.csv', fileId: 'ali_bad' }],
        images: [], records: [], forwardIds: [],
      });
      await app.qqWs.ingestEvent({
        key: 'private:100001', userId: '100001', sender: '主人', messageId: 'g2_m3',
        plain: '帮我核对一下这两份账单，把重复的纠正一下，整理成表格给我。',
        files: [], images: [], records: [], forwardIds: [],
      });
      clock.now += 10_000;
      await app.scheduler.tick(clock.now);
      const dlg2 = () => app.delegationService.summary().delegations.find((d) => d.sourceMessageId === 'g2_m3');
      assert.equal(dlg2().status, 'needs_materials', '第二份损坏时必须进入 needs_materials');
      assert.equal(counters.computeTotal, computeBefore6c, '第二份损坏不得执行核算');
      const parseAfterBad = counters.parseTotal; // wx1 解析 1 次 + ali_bad 失败尝试 1 次 = +2

      // 补交同名正常文件，同时开启文件回执不确定 -> 复用 wx1 检查点，仅解析 ali_fixed，文件冻结不重发
      uncertainFileReceipt = true;
      clock.now += 10_000;
      await app.qqWs.ingestEvent({
        key: 'private:100001', userId: '100001', sender: '主人', messageId: 'g2_m4',
        plain: '[文件:alipay_bad.csv]', files: [{ name: 'alipay_bad.csv', fileId: 'ali_fixed' }],
        images: [], records: [], forwardIds: [],
      });
      clock.now += 10_000;
      await app.scheduler.tick(clock.now);
      assert.equal(counters.parseTotal, parseAfterBad + 1, '补交修复文件后仅解析新文件，复用微信解析检查点');
      assert.equal(counters.computeTotal, computeBefore6c + 1);
      const dlg2FileDlv = () => app.delegationService.summary().deliveries.find((d) => d.delegationId === dlg2().delegationId && d.partKind === 'table_file');
      assert.equal(dlg2FileDlv().status, 'unknown_frozen', '文件回执缺失必须冻结为 unknown_frozen');
      const fileUploadsAfterFreeze = sends.filter((s) => s.kind === 'file').length;
      clock.now += 120_000;
      await app.scheduler.tick(clock.now);
      assert.equal(sends.filter((s) => s.kind === 'file').length, fileUploadsAfterFreeze, 'unknown_frozen 绝不得盲目重发文件');
      assert.equal(parseBefore6c > 0, true);
    } finally {
      try { app.stop(); } catch {}
      safeRm(dir);
    }
  });

  // ---------------------------------------------------------------------------
  // Test 7: 默认配置红线（work.delegation.enabled 保持默认 false）
  // ---------------------------------------------------------------------------
  await test('2B2A-7: 默认配置 work.delegation.enabled 保持 false 且不自动启用账单处理器', async () => {
    const dir = makeTmp('default-off');
    try {
      const app = makeIsolatedApp(dir, { roleId: 'cetus', ownerQQ: '100001', enabled: false });
      try {
        assert.equal(app.delegationService, null, '关闭开关时不应启用 delegationService');
      } finally {
        app.stop();
      }
      const exampleCfg = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'config.example.json'), 'utf8'));
      assert.notEqual(exampleCfg?.work?.delegation?.enabled, true, 'config.example.json 默认开关必须保持关闭');
    } finally {
      safeRm(dir);
    }
  });

  // ---------------------------------------------------------------------------
  // Test 8: 同名冲突澄清、跨文件同账户去重、支付宝跨账户退款隔离与逐行完整性核对
  // ---------------------------------------------------------------------------
  await test('2B2A-8: 同名冲突澄清、跨文件同账户去重、支付宝跨账户退款隔离与逐行完整性核对', async () => {
    const { createWalletLedgerProcessor } = requireWalletMod();
    const proc = createWalletLedgerProcessor();

    // 8a. 跨文件同账户重叠订单只计一次 + 支付宝跨账户同号退款绝不互串 + 逐行完整性
    const aliAcct1FileA = Buffer.from([
      '支付宝交易记录明细查询',
      '账号:[alice@example.com]',
      '------------------------------------------------------------------------------------',
      '交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注',
      '2026-12-01 09:00:00,餐饮美食,早茶店,tea@example.com,早茶,支出,60.00,余额,交易成功,2026120122001400000000000001,MCH_OVERLAP,',
      '2026-12-02 10:00:00,日用百货,文具店,pen@example.com,笔记本,支出,25.00,余额,交易成功,2026120222001400000000000002,MCH_SHARED_ID,',
      '2026-12-02 11:00:00,餐饮美食,取消店,c@example.com,取消单,不计收支,15.00,,交易关闭,2026120222001400000000000003,MCH_C3,',
      '2026-12-02 12:00:00,餐饮美食,坏金额店,b@example.com,坏金额,支出,12.345,余额,交易成功,2026120222001400000000000004,MCH_B4,',
    ].join('\n'), 'utf8');
    const aliAcct1FileB = Buffer.from([
      '支付宝交易记录明细查询',
      '账号:[alice@example.com]',
      '------------------------------------------------------------------------------------',
      '交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注',
      '2026-12-01 09:00:00,餐饮美食,早茶店,tea@example.com,早茶,支出,60.00,余额,交易成功,2026120122001400000000000001,MCH_OVERLAP,',
      '2026-12-03 10:00:00,交通出行,地铁,sub@example.com,乘车,支出,5.00,余额,交易成功,2026120322001400000000000005,MCH_NEW5,',
    ].join('\n'), 'utf8');
    const aliAcct2Refund = Buffer.from([
      '支付宝交易记录明细查询',
      '账号:[bob@example.com]',
      '------------------------------------------------------------------------------------',
      '交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注',
      '2026-12-02 15:00:00,退款,文具店,pen@example.com,退款-笔记本,不计收支,25.00,余额,退款成功,2026120222001400000000000002_REF1,MCH_SHARED_ID,',
    ].join('\n'), 'utf8');

    const p1 = await proc.parseMaterial({ material: { materialId: 'ma1', contentSha256: 'ha1' }, rawBytes: aliAcct1FileA });
    const p2 = await proc.parseMaterial({ material: { materialId: 'ma2', contentSha256: 'ha2' }, rawBytes: aliAcct1FileB });
    const p3 = await proc.parseMaterial({ material: { materialId: 'mb1', contentSha256: 'hb1' }, rawBytes: aliAcct2Refund });
    const res = await proc.computeResult({
      parsedMaterials: [
        { materialId: 'ma1', contentSha256: 'ha1', output: p1 },
        { materialId: 'ma2', contentSha256: 'ha2', output: p2 },
        { materialId: 'mb1', contentSha256: 'hb1', output: p3 },
      ],
      corrections: [],
    });

    // 独立手算：
    // - 总消费：6000 (早茶去重计1次) + 2500 (笔记本) + 500 (地铁) = 9000 分
    // - Bob 的 2500 分退款绝不能冲减 Alice 的笔记本 -> refundsAppliedMinor = 0, refundPendingMinor = 2500
    // - consumptionAfterVerifiedRefundsMinor = 9000 分
    // - 逐行完整性：总输入数据行 = 4 + 2 + 1 = 7 行：
    //   有效活跃行 4 条（3 支出 + 1 退款入待核） + 重复排除 1 条 + 关闭排除 1 条 + 坏金额行 1 条 = 7 行！
    assert.equal(res.currencySummaries.CNY.consumptionGrossMinor, 9000);
    assert.equal(res.currencySummaries.CNY.refundsAppliedMinor, 0);
    assert.equal(res.currencySummaries.CNY.refundPendingMinor, 2500);
    assert.equal(res.currencySummaries.CNY.consumptionAfterVerifiedRefundsMinor, 9000);
    assert.equal(res.metrics.totalInputDataRows, 7);
    assert.equal(res.metrics.activeRowCount + res.metrics.excludedCount + res.metrics.parseErrorCount, 7, '每一输入行均必须可解释为有效、重复、明确排除或坏行待核');
    const outCsv = parseOutputCsvBytes(res.fileBytes);
    const badReviewCsv = outCsv.records.find((r) => r.review_kind === 'parse_error' && r.reason === 'amount_precision_exceeded');
    assert.ok(badReviewCsv, '输出 CSV 必须含坏行待核记录');
    assert.equal(badReviewCsv.source_line, '8', '坏行精确原始行号（含前导行）必须保留');

    // 8b. 同名异内容冲突在 2A 工作流中触发澄清，确认后正常完成
    const dir = makeTmp('same-name-conflict');
    const clock = { now: new Date(2026, 11, 21, 16, 0, 0).getTime() };
    const { wechatXlsx } = buildMainScenarioSamples();
    const fMap = new Map([
      ['v1', { bytes: aliAcct1FileA, name: 'alipay.csv' }],
      ['v2', { bytes: aliAcct1FileB, name: 'alipay.csv' }],
      ['wx', { bytes: wechatXlsx, name: 'wechat.xlsx' }],
    ]);
    const sends = [];
    const onebot = {
      async getPrivateFileUrl(_u, id) { const f = fMap.get(id); return f ? { url: `mock://${id}`, bytes: f.bytes, name: f.name } : null; },
      async sendPrivateMsg(_u, m) { sends.push({ kind: 'text', text: String(m || '') }); return { message_id: `sn_t_${sends.length}` }; },
      async uploadPrivateFile(_u, { name }) { sends.push({ kind: 'file', name }); return { file_id: `sn_f_${sends.length}` }; },
    };
    const app = makeIsolatedApp(dir, { roleId: 'cetus', ownerQQ: '100001', clock, onebotMock: onebot });
    try {
      app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });
      app.delegationService.registerProcessor(createWalletLedgerProcessor());
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'sn_1', plain: '[文件:wechat.xlsx]', files: [{ name: 'wechat.xlsx', fileId: 'wx' }], images: [], records: [], forwardIds: [] });
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'sn_2', plain: '[文件:alipay.csv]', files: [{ name: 'alipay.csv', fileId: 'v1' }], images: [], records: [], forwardIds: [] });
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'sn_3', plain: '[文件:alipay.csv]', files: [{ name: 'alipay.csv', fileId: 'v2' }], images: [], records: [], forwardIds: [] });
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'sn_4', plain: '帮我核对一下这两份账单，把重复的纠正一下，整理成表格给我。', files: [], images: [], records: [], forwardIds: [] });
      clock.now += 10_000;
      await app.scheduler.tick(clock.now);
      let sum = app.delegationService.summary();
      assert.equal(sum.delegations[0].status, 'needs_materials', '同名异内容冲突不得静默覆盖，必须等待确认');
      const v2Mat = sum.materials.find((m) => m.sourceMessageId === 'sn_3');
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'sn_5', plain: `确认 ${v2Mat.refCode}`, files: [], images: [], records: [], forwardIds: [] });
      clock.now += 10_000;
      await app.scheduler.tick(clock.now);
      sum = app.delegationService.summary();
      assert.equal(sum.delegations[0].status, 'delivered', '主人确认指定版本后应完成核算并交付');
      assert.equal(sends.filter((s) => s.kind === 'file').length, 1);
    } finally {
      try { app.stop(); } catch {}
      safeRm(dir);
    }
  });

  // ---------------------------------------------------------------------------
  // Test 9 (R1): 完整数量/量词解析、上限提示、指定平台校验、单平台隔离、重启/补件/取消与旧库迁移
  // ---------------------------------------------------------------------------
  await test('2B2A-9: R1 完整数量/量词/上限/指定平台约束、单平台不扩权、重启补件复用与旧库迁移', async () => {
    const { detectDelegationIntent, ensureDelegationSchema } = await import('../core/work/delegation.js');
    const { DatabaseSync } = await import('node:sqlite');
    const { createWalletLedgerProcessor, WALLET_PARSER_VERSION } = requireWalletMod();
    assert.equal(WALLET_PARSER_VERSION, 'wallet-parser-v3', '修复 S1-S3 后解析器版本必须升级至 wallet-parser-v3');

    // 9a. 数量、常用量词、防子串误命中、非材料单位防误命中、各N份与同平台N份
    const cases = [
      ['帮我核对一下这两份账单，把重复的纠正一下，整理成表格给我。', 2, {}],
      ['帮我核对一下这两个文件的账单，把重复的纠正一下，整理成表格给我。', 2, {}],
      ['帮我核对一下这3个账单，把重复的纠正一下，整理成表格给我。', 3, {}],
      ['帮我核对一下12份账单，把重复的纠正一下，整理成表格给我。', 12, {}],
      ['帮我核对一下十二份账单，把重复的纠正一下，整理成表格给我。', 12, {}],
      ['帮我核对一下微信和支付宝的账单，把重复的纠正一下，整理成表格给我。', 2, { wechat: 1, alipay: 1 }],
      ['帮我核对一下微信和支付宝各一份账单，整理成表格给我。', 2, { wechat: 1, alipay: 1 }],
      ['帮我核对一下微信和支付宝各两份账单，整理成表格给我。', 4, { wechat: 2, alipay: 2 }],
      ['帮我核对一下两份微信账单，把重复的纠正一下，整理成表格给我。', 2, { wechat: 2 }],
      ['帮我核对一下12月的500元账单，把重复的纠正一下，整理成表格给我。', 1, {}],
    ];
    for (const [text, expCount, expPlats] of cases) {
      const intent = detectDelegationIntent(text, { isOwner: true, isDirectPrivate: true });
      assert.equal(intent.matched, true, `应识别委托: ${text}`);
      assert.equal(intent.expectedMaterialCount, expCount, `预期份数错误: ${text}`);
      assert.deepEqual(intent.requiredPlatforms, expPlats, `预期平台错误: ${text}`);
    }

    // 9b. 要求微信和支付宝时，两份不同微信（即使其中一份错名成“支付宝账单.csv”）绝不交付；重启后补真支付宝仅解析新文件
    const dir = makeTmp('r1-platforms');
    const clock = { now: new Date(2026, 11, 21, 17, 0, 0).getTime() };
    const wxHeader = '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注';
    const wxA = Buffer.from(['微信支付账单明细', '微信号：[wx_r1_a]', wxHeader, '2026-12-01 10:00:00,商户消费,甲店,咖啡,支出,¥50.00,零钱,支付成功,WX_R1_01,MR1_1,'].join('\n'), 'utf8');
    const wxB = Buffer.from(['微信支付账单明细', '微信号：[wx_r1_a]', wxHeader, '2026-12-02 10:00:00,商户消费,乙店,面包,支出,¥30.00,零钱,支付成功,WX_R1_02,MR1_2,'].join('\n'), 'utf8');
    const aliReal = Buffer.from([
      '支付宝交易记录明细查询', '账号:[r1@example.com]',
      '交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注',
      '2026-12-03 10:00:00,餐饮美食,丙店,c@example.com,午餐,支出,40.00,余额,交易成功,2026120322001400000000000099,MA1,',
    ].join('\n'), 'utf8');
    const fMap = new Map([
      ['wxA', { bytes: wxA, name: '微信1.csv' }],
      ['wxB_fake_ali', { bytes: wxB, name: '支付宝账单.csv' }],
      ['aliReal', { bytes: aliReal, name: 'real_export.csv' }],
    ]);
    const sends = [];
    const onebot = {
      async getPrivateFileUrl(_u, id) { const f = fMap.get(id); return f ? { url: `mock://${id}`, bytes: f.bytes, name: f.name } : null; },
      async sendPrivateMsg(_u, m) { sends.push({ kind: 'text', text: String(m || '') }); return { message_id: `r1_t_${sends.length}` }; },
      async uploadPrivateFile(_u, { name }) { sends.push({ kind: 'file', name }); return { file_id: `r1_f_${sends.length}` }; },
    };
    const c = { parse: 0, compute: 0 };
    const wrapP = () => {
      const inner = createWalletLedgerProcessor();
      return {
        ruleVersion: inner.ruleVersion,
        async parseMaterial(a) { c.parse += 1; return inner.parseMaterial(a); },
        async computeResult(a) { c.compute += 1; return inner.computeResult(a); },
      };
    };

    let app = makeIsolatedApp(dir, { roleId: 'vela', ownerQQ: '100001', clock, onebotMock: onebot });
    try {
      app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });
      app.delegationService.registerProcessor(wrapP());
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'r1_1', plain: '[文件:微信1.csv]', files: [{ name: '微信1.csv', fileId: 'wxA' }], images: [], records: [], forwardIds: [] });
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'r1_2', plain: '[文件:支付宝账单.csv]', files: [{ name: '支付宝账单.csv', fileId: 'wxB_fake_ali' }], images: [], records: [], forwardIds: [] });
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'r1_3', plain: '帮我核对一下微信和支付宝的账单，把重复的纠正一下，整理成表格给我。', files: [], images: [], records: [], forwardIds: [] });
      clock.now += 10_000;
      await app.scheduler.tick(clock.now);

      assert.equal(app.delegationService.summary().delegations[0].status, 'needs_materials', '两份微信不得满足微信+支付宝要求');
      assert.equal(c.parse, 2);
      assert.equal(c.compute, 0);
      assert.equal(sends.filter((s) => s.kind === 'file').length, 0);

      // 重启后约束依然生效，补交真正支付宝仅解析新增 1 份，复用前 2 份检查点
      app.stop();
      app = makeIsolatedApp(dir, { roleId: 'vela', ownerQQ: '100001', clock, onebotMock: onebot });
      app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });
      app.delegationService.registerProcessor(wrapP());
      clock.now += 10_000;
      await app.scheduler.tick(clock.now);
      assert.equal(app.delegationService.summary().delegations[0].status, 'needs_materials', '重启后仍保持平台缺口约束');
      assert.equal(c.compute, 0);

      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'r1_4', plain: '[文件:real_export.csv]', files: [{ name: 'real_export.csv', fileId: 'aliReal' }], images: [], records: [], forwardIds: [] });
      clock.now += 10_000;
      await app.scheduler.tick(clock.now);
      assert.equal(app.delegationService.summary().delegations[0].status, 'delivered');
      assert.equal(c.parse, 3, '补齐后只解析新增支付宝 1 份，不重解析前两份微信');
      assert.equal(c.compute, 1);
      assert.equal(sends.filter((s) => s.kind === 'file').length, 1);

      // 9c. 超出单次份数上限（25份 > 默认 20）明确提示并阻断 + 取消后不执行
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'r1_5', plain: '[文件:微信1.csv]', files: [{ name: '微信1.csv', fileId: 'wxA' }], images: [], records: [], forwardIds: [] });
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'r1_6', plain: '帮我核对一下25份账单，整理成表格给我。', files: [], images: [], records: [], forwardIds: [] });
      clock.now += 10_000;
      await app.scheduler.tick(clock.now);
      const dMax = app.delegationService.summary().delegations.find((d) => d.sourceMessageId === 'r1_6');
      assert.equal(dMax.status, 'needs_materials');
      assert.equal(dMax.missing[0]?.kind, 'expected_material_count_exceeded');
      app.delegationService.cancelDelegation(dMax.delegationId, { by: 'owner', reason: '超限取消' });
      assert.equal(app.delegationService.summary().delegations.find((d) => d.delegationId === dMax.delegationId).status, 'cancelled');

      // 9d. 明确只要微信时，不把暂存中的支付宝附件扩权吞入
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'r1_7', plain: '[文件:微信1.csv]', files: [{ name: '微信1.csv', fileId: 'wxA' }], images: [], records: [], forwardIds: [] });
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'r1_8', plain: '[文件:real_export.csv]', files: [{ name: 'real_export.csv', fileId: 'aliReal' }], images: [], records: [], forwardIds: [] });
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'r1_9', plain: '帮我核对一下这份微信账单，整理成表格给我。', files: [], images: [], records: [], forwardIds: [] });
      const aliStaged = app.delegationService.summary().materials.find((m) => m.sourceMessageId === 'r1_8');
      assert.equal(aliStaged.storageTier, 'staging', '明确只要微信时，暂存的支付宝附件绝不得自动授权吞入');

      // 9e. 旧库迁移兼容性（缺少 expected_material_count 和 required_platforms_json）
      const migDb = new DatabaseSync(':memory:');
      migDb.exec('CREATE TABLE work_items (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT \'open\')');
      migDb.exec(`CREATE TABLE work_delegations (
        delegation_id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL, role_id TEXT NOT NULL, owner_qq TEXT NOT NULL,
        conversation_key TEXT NOT NULL, source_message_id TEXT NOT NULL, dedup_key TEXT NOT NULL UNIQUE,
        intent_kind TEXT NOT NULL, rule_version TEXT NOT NULL, input_version INTEGER NOT NULL DEFAULT 1,
        result_version INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, corrections_json TEXT NOT NULL DEFAULT '[]',
        missing_json TEXT NOT NULL DEFAULT '[]', ambiguity_json TEXT NOT NULL DEFAULT '[]',
        last_error_code TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, cancelled_at INTEGER
      )`);
      ensureDelegationSchema(migDb);
      const cols = new Set(migDb.prepare('PRAGMA table_info(work_delegations)').all().map((x) => x.name));
      assert.ok(cols.has('expected_material_count') && cols.has('required_platforms_json'));
      migDb.close();
    } finally {
      try { app.stop(); } catch {}
      safeRm(dir);
    }
  });

  // ---------------------------------------------------------------------------
  // Test 10 (R2): 中间分隔线、真正页尾、页尾后再有明细、重复表头、分段换账户与多工作表逐行对账
  // ---------------------------------------------------------------------------
  await test('2B2A-10: R2 分隔线/页尾后明细不静默漏行、重复表头、新分段重校验与逐行全量对账', async () => {
    const { parseWalletStatement, createWalletLedgerProcessor } = requireWalletMod();
    const proc = createWalletLedgerProcessor();
    const hdr = '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注';

    // 10a. CSV：500元 -> 分隔线 -> 70元 -> 页尾汇总 -> 又来 30元 -> 重复表头 -> 20元 -> 新分段无强账号 15元
    const csvBytes = Buffer.from([
      '微信支付账单明细',
      '微信号：[wx_r2_main]',
      hdr,
      '2026-12-01 10:00:00,商户消费,甲,货1,支出,¥500.00,零钱,支付成功,R2_1,M1,',
      '----------',
      '2026-12-01 11:00:00,商户消费,乙,货2,支出,¥70.00,零钱,支付成功,R2_2,M2,',
      '共2笔记录',
      '2026-12-01 12:00:00,商户消费,丙,货3,支出,¥30.00,零钱,支付成功,R2_3,M3,',
      hdr,
      '2026-12-01 13:00:00,商户消费,丁,货4,支出,¥20.00,零钱,支付成功,R2_4,M4,',
      '微信支付账单明细',
      hdr,
      '2026-12-01 14:00:00,商户消费,戊,货5,支出,¥15.00,零钱,支付成功,R2_5,M5,',
    ].join('\n'), 'utf8');

    const pCsv = parseWalletStatement(csvBytes, { material: { materialId: 'm_r2_csv' } });
    assert.equal(pCsv.rows.length, 5, '分隔线/页尾/重复表头后的所有 5 笔交易均须计入');
    // 校验物理全行守恒
    assert.equal(
      pCsv.summary.preambleRowCount + pCsv.summary.headerRowCount + pCsv.summary.ignoredMetaRowCount + pCsv.summary.totalDataRows,
      pCsv.summary.totalRawNonEmptyRows,
      '全部非空行均须按前导/表头/分隔页尾/明细逐行对账守恒',
    );
    assert.equal(pCsv.rows[3].accountStatus, 'known', '纯重复表头继承本段强账号');
    assert.equal(pCsv.rows[4].accountStatus, 'unknown', '新分段标题后缺少强账号须重置为 unknown 不得误继承上段');

    const rCsv = await proc.computeResult({ parsedMaterials: [{ materialId: 'm_r2_csv', contentSha256: 'h_r2_csv', output: pCsv }], corrections: [] });
    // 手算：50000 + 7000 + 3000 + 2000 + 1500 = 63500 分
    assert.equal(rCsv.currencySummaries.CNY.consumptionGrossMinor, 63500);
    assert.ok(rCsv.pendingReviewItems.some((x) => x.kind === 'account_identity_missing'));

    // 10b. XLSX 多工作表 + 中间分隔线
    const xlsxBytes = buildSyntheticXlsx({
      sheets: [
        { name: '说明页', rows: [{ rowNum: 1, cells: ['仅说明'] }] },
        {
          name: '表1',
          rows: [
            { rowNum: 1, cells: ['微信号：[wx_r2_xlsx]'] },
            { rowNum: 2, cells: hdr.split(',') },
            { rowNum: 3, cells: '2026-12-01 10:00:00,商户消费,甲,货1,支出,500.00,零钱,支付成功,XR2_1,M1,'.split(',') },
            { rowNum: 4, cells: ['----------'] },
            { rowNum: 5, cells: '2026-12-01 11:00:00,商户消费,乙,货2,支出,70.00,零钱,支付成功,XR2_2,M2,'.split(',') },
          ],
        },
        {
          name: '表2',
          rows: [
            { rowNum: 1, cells: ['微信号：[wx_r2_xlsx]'] },
            { rowNum: 2, cells: hdr.split(',') },
            { rowNum: 3, cells: '2026-12-02 10:00:00,商户消费,丙,货3,支出,10.00,零钱,支付成功,XR2_3,M3,'.split(',') },
          ],
        },
      ],
    });
    const pXlsx = await proc.parseMaterial({ material: { materialId: 'm_r2_x', contentSha256: 'h_r2_x' }, rawBytes: xlsxBytes });
    const rXlsx = await proc.computeResult({ parsedMaterials: [{ materialId: 'm_r2_x', contentSha256: 'h_r2_x', output: pXlsx }], corrections: [] });
    assert.equal(rXlsx.currencySummaries.CNY.consumptionGrossMinor, 58000, 'XLSX 分隔线后 70 元与第二工作表 10 元均须计入 (500+70+10=580)');
    assert.equal(rXlsx.approvalStatus, 'reconciled_ready');
  });

  // ---------------------------------------------------------------------------
  // Test 11 (R3): 弱账户证据（昵称、脱敏、占位符、支付宝脱敏）不跨文件合并或冲减；同昵称不同强账号隔离
  // ---------------------------------------------------------------------------
  await test('2B2A-11: R3 昵称/脱敏/占位符弱账户不自动跨文件合并冲减，同昵称不同强账号严格隔离', async () => {
    const { createWalletLedgerProcessor } = requireWalletMod();
    const proc = createWalletLedgerProcessor();
    const wxHdr = '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注,原交易单号';
    const aliHdr = '交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注';

    // 11a. 微信仅昵称 / 微信掩码 / 微信占位符：跨文件退款绝不自动冲减（0 冲减 + account_identity_weak）
    for (const weakAcct of ['微信昵称：[SynthOwner_WX]', '微信昵称：[小明]', '微信号：[wx***12]', '微信号：[未知]']) {
      const f1 = Buffer.from(['微信支付账单明细', weakAcct, wxHdr, '2026-12-01 12:00:00,商户消费,甲,货,支出,500.00,零钱,支付成功,W_X1,M1,,'].join('\n'), 'utf8');
      const f2 = Buffer.from(['微信支付账单明细', weakAcct, wxHdr, '2026-12-02 12:00:00,退款,甲,退,收入,200.00,零钱,退款成功,W_R1,M1,,W_X1'].join('\n'), 'utf8');
      const p1 = await proc.parseMaterial({ material: { materialId: 'w1', contentSha256: 'hw1' }, rawBytes: f1 });
      const p2 = await proc.parseMaterial({ material: { materialId: 'w2', contentSha256: 'hw2' }, rawBytes: f2 });
      const res = await proc.computeResult({ parsedMaterials: [{ materialId: 'w1', contentSha256: 'hw1', output: p1 }, { materialId: 'w2', contentSha256: 'hw2', output: p2 }], corrections: [] });
      assert.equal(res.currencySummaries.CNY.refundsAppliedMinor, 0, `弱账户证据 ${weakAcct} 绝不得跨文件自动冲减退款`);
      assert.equal(res.currencySummaries.CNY.consumptionAfterVerifiedRefundsMinor, 50000);
      assert.ok(res.pendingReviewItems.some((x) => x.kind === 'account_identity_weak'));
    }

    // 11b. 支付宝脱敏账号（a***@example.com / 138****5678）不跨文件冲减也不跨文件去重
    for (const weakAli of ['支付宝账号：[a***@example.com]', '账号:[138****5678]']) {
      const a1 = Buffer.from(['支付宝交易记录明细查询', weakAli, aliHdr, '2026-12-01 12:00:00,餐饮,甲,a@e.com,餐,支出,500.00,余额,交易成功,2026120122001400000000000101,MA1,'].join('\n'), 'utf8');
      const a2 = Buffer.from(['支付宝交易记录明细查询', weakAli, aliHdr, '2026-12-02 12:00:00,退款,甲,a@e.com,退款-餐,不计收支,200.00,余额,退款成功,2026120122001400000000000101_R1,MA1,'].join('\n'), 'utf8');
      const pa1 = await proc.parseMaterial({ material: { materialId: 'a1', contentSha256: 'ha1' }, rawBytes: a1 });
      const pa2 = await proc.parseMaterial({ material: { materialId: 'a2', contentSha256: 'ha2' }, rawBytes: a2 });
      const res = await proc.computeResult({ parsedMaterials: [{ materialId: 'a1', contentSha256: 'ha1', output: pa1 }, { materialId: 'a2', contentSha256: 'ha2', output: pa2 }], corrections: [] });
      assert.equal(res.currencySummaries.CNY.refundsAppliedMinor, 0, `支付宝脱敏账号 ${weakAli} 不得自动冲减`);
      assert.ok(res.pendingReviewItems.some((x) => x.kind === 'account_identity_weak'));
    }

    // 11c. 同昵称 [小明] 但不同强微信号 [wx_real_a] vs [wx_real_b] -> 严格隔离，绝不合并也绝不跨账户冲减
    const sameNickA = Buffer.from(['微信支付账单明细', '微信昵称：[小明]', '微信号：[wx_real_a]', wxHdr, '2026-12-01 12:00:00,商户消费,甲,货,支出,500.00,零钱,支付成功,SAME_TX_1,M1,,'].join('\n'), 'utf8');
    const sameNickB = Buffer.from(['微信支付账单明细', '微信昵称：[小明]', '微信号：[wx_real_b]', wxHdr, '2026-12-01 12:00:00,商户消费,甲,货,支出,500.00,零钱,支付成功,SAME_TX_1,M1,,', '2026-12-02 12:00:00,退款,甲,退,收入,200.00,零钱,退款成功,R_B1,M1,,SAME_TX_1'].join('\n'), 'utf8');
    const psA = await proc.parseMaterial({ material: { materialId: 'snA', contentSha256: 'hsnA' }, rawBytes: sameNickA });
    const psB = await proc.parseMaterial({ material: { materialId: 'snB', contentSha256: 'hsnB' }, rawBytes: sameNickB });
    const rSameNick = await proc.computeResult({ parsedMaterials: [{ materialId: 'snA', contentSha256: 'hsnA', output: psA }, { materialId: 'snB', contentSha256: 'hsnB', output: psB }], corrections: [] });
    // 手算：A 50000 + B 50000 = 100000 总消费；B 退款 20000 只冲 B -> 净消费 80000
    assert.equal(rSameNick.currencySummaries.CNY.consumptionGrossMinor, 100000);
    assert.equal(rSameNick.currencySummaries.CNY.refundsAppliedMinor, 20000);
    assert.equal(rSameNick.currencySummaries.CNY.consumptionAfterVerifiedRefundsMinor, 80000);
    assert.equal(rSameNick.approvalStatus, 'reconciled_ready');
  });

  // ---------------------------------------------------------------------------
  // Test 12 (R4): 商户单号跨商户冲突、同名歧义、缺商户、编号前缀冲突、可靠父单矛盾线索
  // ---------------------------------------------------------------------------
  await test('2B2A-12: R4 商户单号跨商户冲突/缺商户/歧义/前缀与可靠父单矛盾线索全拦截', async () => {
    const { createWalletLedgerProcessor } = requireWalletMod();
    const proc = createWalletLedgerProcessor();
    const wxHdr = '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注,原交易单号';
    const runWx = async (lines) => {
      const rawBytes = Buffer.from(['微信支付账单明细', '微信号：[wx_r4_acct]', wxHdr, ...lines].join('\n'), 'utf8');
      const output = await proc.parseMaterial({ material: { materialId: 'mr4', contentSha256: 'hr4' }, rawBytes });
      return proc.computeResult({ parsedMaterials: [{ materialId: 'mr4', contentSha256: 'hr4', output }], corrections: [] });
    };

    // 12a. 不同商户共用 M1（无父单）-> 0 冲减 + refund_clue_conflict
    const rDiff = await runWx([
      '2026-12-01 12:00:00,商户消费,甲,货,支出,500.00,零钱,支付成功,X1,M1,,',
      '2026-12-02 12:00:00,退款,乙,退,收入,200.00,零钱,退款成功,R1,M1,,',
    ]);
    assert.equal(rDiff.currencySummaries.CNY.refundsAppliedMinor, 0);
    assert.ok(rDiff.pendingReviewItems.some((x) => x.kind === 'refund_clue_conflict'));

    // 12b. 同名两笔消费共用 M1（歧义）-> 0 冲减 + refund_parent_ambiguous
    const rAmb = await runWx([
      '2026-12-01 12:00:00,商户消费,甲,货1,支出,500.00,零钱,支付成功,X1,M1,,',
      '2026-12-01 13:00:00,商户消费,甲,货2,支出,500.00,零钱,支付成功,X2,M1,,',
      '2026-12-02 12:00:00,退款,甲,退,收入,200.00,零钱,退款成功,R1,M1,,',
    ]);
    assert.equal(rAmb.currencySummaries.CNY.refundsAppliedMinor, 0);
    assert.ok(rAmb.pendingReviewItems.some((x) => x.kind === 'refund_parent_ambiguous'));

    // 12c. 缺商户（空或通用“商户”）+ 同 M1 -> 0 冲减 + refund_weak_clue_needs_review
    const rNoMerch = await runWx([
      '2026-12-01 12:00:00,商户消费,甲,货,支出,500.00,零钱,支付成功,X1,M1,,',
      '2026-12-02 12:00:00,退款,,退,收入,200.00,零钱,退款成功,R1,M1,,',
    ]);
    assert.equal(rNoMerch.currencySummaries.CNY.refundsAppliedMinor, 0);
    assert.ok(rNoMerch.pendingReviewItems.some((x) => x.kind === 'refund_weak_clue_needs_review'));

    // 12d. 可靠父单但线索矛盾（原交易单号指 X1(甲/M1)，退款却写乙或 M9）-> 0 冲减 + refund_clue_conflict
    const rContra = await runWx([
      '2026-12-01 12:00:00,商户消费,甲,货,支出,500.00,零钱,支付成功,X1,M1,,',
      '2026-12-02 12:00:00,退款,乙,退,收入,200.00,零钱,退款成功,R1,M1,,X1',
    ]);
    assert.equal(rContra.currencySummaries.CNY.refundsAppliedMinor, 0);
    assert.ok(rContra.pendingReviewItems.some((x) => x.kind === 'refund_clue_conflict'));

    // 12e. 可靠父单且线索一致 -> 正常冲减 20000，净消费 30000
    const rGood = await runWx([
      '2026-12-01 12:00:00,商户消费,甲,货,支出,500.00,零钱,支付成功,X1,M1,,',
      '2026-12-02 12:00:00,退款,甲,退,收入,200.00,零钱,退款成功,R1,M1,,X1',
    ]);
    assert.equal(rGood.currencySummaries.CNY.refundsAppliedMinor, 20000);
    assert.equal(rGood.currencySummaries.CNY.consumptionAfterVerifiedRefundsMinor, 30000);
    assert.equal(rGood.approvalStatus, 'reconciled_ready');

    // 12f. 支付宝编号前缀但商户矛盾 -> 0 冲减 + refund_clue_conflict
    const aliBytes = Buffer.from([
      '支付宝交易记录明细查询', '账号:[r4@example.com]',
      '交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注',
      '2026-12-01 12:00:00,餐饮,甲,a@e.com,餐,支出,500.00,余额,交易成功,2026120122001400000000000201,M1,',
      '2026-12-02 12:00:00,退款,乙,b@e.com,退,不计收支,200.00,余额,退款成功,2026120122001400000000000201_REF1,M1,',
    ].join('\n'), 'utf8');
    const pAli = await proc.parseMaterial({ material: { materialId: 'ma4', contentSha256: 'ha4' }, rawBytes: aliBytes });
    const rAli = await proc.computeResult({ parsedMaterials: [{ materialId: 'ma4', contentSha256: 'ha4', output: pAli }], corrections: [] });
    assert.equal(rAli.currencySummaries.CNY.refundsAppliedMinor, 0);
    assert.ok(rAli.pendingReviewItems.some((x) => x.kind === 'refund_clue_conflict'));
  });

  // ---------------------------------------------------------------------------
  // Test 13 (R5): 支付宝旧版「成功退款（元）」列全边界 + 身份/币种/退款公式单元格拦截
  // ---------------------------------------------------------------------------
  await test('2B2A-13: R5 支付宝旧版成功退款列（部分/全额/独立退款共存不重扣/冲突/重复导入/负值/超额）与公式全审', async () => {
    const { parseWalletStatement, createWalletLedgerProcessor } = requireWalletMod();
    const proc = createWalletLedgerProcessor();
    const legHdr = '交易号,商家订单号,交易创建时间,付款时间,最近修改时间,交易来源地,类型,交易对方,商品名称,金额（元）,收/支,交易状态,服务费（元）,成功退款（元）,备注,资金状态';
    const makeLeg = (lines) => Buffer.from(['支付宝交易记录', '支付宝账号：[legacy@sample.invalid]', legHdr, ...lines].join('\n'), 'utf8');

    // 13a. 部分退款（200/500 无独立退款行）-> 单列待核含来源与金额
    const pPart = await proc.parseMaterial({ material: { materialId: 'l1', contentSha256: 'hl1' }, rawBytes: makeLeg(['TX100,M1,2026-11-01 12:00:00,2026-11-01 12:00:00,2026-11-01 12:00:00,其他,消费,甲,商品,500.00,支出,交易成功,0,200.00,,已支出']) });
    const rPart = await proc.computeResult({ parsedMaterials: [{ materialId: 'l1', contentSha256: 'hl1', output: pPart }], corrections: [] });
    assert.equal(rPart.currencySummaries.CNY.consumptionAfterVerifiedRefundsMinor, 50000);
    assert.equal(rPart.currencySummaries.CNY.refundsAppliedMinor, 0);
    const revPart = rPart.pendingReviewItems.find((x) => x.kind === 'refund_column_unverified_without_refund_row');
    assert.ok(revPart && revPart.amountMinor === 20000 && revPart.rowIndex === 4);

    // 13b. 全额退款（500/500）重复导入两份 -> 幂等只生成 1 条待核
    const pFull1 = await proc.parseMaterial({ material: { materialId: 'lf1', contentSha256: 'hlf1' }, rawBytes: makeLeg(['TX200,M2,2026-11-01 12:00:00,2026-11-01 12:00:00,2026-11-01 12:00:00,其他,消费,甲,商品,500.00,支出,交易成功,0,500.00,,已支出']) });
    const pFull2 = await proc.parseMaterial({ material: { materialId: 'lf2', contentSha256: 'hlf2' }, rawBytes: makeLeg(['TX200,M2,2026-11-01 12:00:00,2026-11-01 12:00:00,2026-11-01 12:00:00,其他,消费,甲,商品,500.00,支出,交易成功,0,500.00,,已支出']) });
    const rFullDup = await proc.computeResult({ parsedMaterials: [{ materialId: 'lf1', contentSha256: 'hlf1', output: pFull1 }, { materialId: 'lf2', contentSha256: 'hlf2', output: pFull2 }], corrections: [] });
    assert.equal(rFullDup.currencySummaries.CNY.consumptionGrossMinor, 50000);
    assert.equal(rFullDup.pendingReviewItems.filter((x) => x.kind === 'refund_column_unverified_without_refund_row').length, 1);

    // 13c. 旧版成功退款列 200 + 独立退款流水 200 -> 恰好冲减 200（绝不重复冲减为 400），且无待核！
    const pMatch = await proc.parseMaterial({
      material: { materialId: 'lm', contentSha256: 'hlm' },
      rawBytes: makeLeg([
        '2026110122001400000000000300,M3,2026-11-01 12:00:00,2026-11-01 12:00:00,2026-11-01 12:00:00,其他,消费,甲,商品,500.00,支出,交易成功,0,200.00,,已支出',
        '2026110122001400000000000300_R1,M3,2026-11-02 12:00:00,2026-11-02 12:00:00,2026-11-02 12:00:00,其他,退款,甲,退款-商品,200.00,不计收支,退款成功,0,0,,已收入',
      ]),
    });
    const rMatch = await proc.computeResult({ parsedMaterials: [{ materialId: 'lm', contentSha256: 'hlm', output: pMatch }], corrections: [] });
    assert.equal(rMatch.currencySummaries.CNY.refundsAppliedMinor, 20000);
    assert.equal(rMatch.currencySummaries.CNY.consumptionAfterVerifiedRefundsMinor, 30000);
    assert.equal(rMatch.pendingReviewItems.length, 0);

    // 13d. 旧版成功退款列 200 与独立退款流水 150 冲突 -> refund_column_amount_conflict
    const pConf = await proc.parseMaterial({
      material: { materialId: 'lc', contentSha256: 'hlc' },
      rawBytes: makeLeg([
        '2026110122001400000000000400,M4,2026-11-01 12:00:00,2026-11-01 12:00:00,2026-11-01 12:00:00,其他,消费,甲,商品,500.00,支出,交易成功,0,200.00,,已支出',
        '2026110122001400000000000400_R1,M4,2026-11-02 12:00:00,2026-11-02 12:00:00,2026-11-02 12:00:00,其他,退款,甲,退款-商品,150.00,不计收支,退款成功,0,0,,已收入',
      ]),
    });
    const rConf = await proc.computeResult({ parsedMaterials: [{ materialId: 'lc', contentSha256: 'hlc', output: pConf }], corrections: [] });
    assert.ok(rConf.pendingReviewItems.some((x) => x.kind === 'refund_column_amount_conflict'));

    // 13e. 负值（-20.00）与超额（600.00 > 500.00）均入待核
    const pBadRef = parseWalletStatement(makeLeg([
      'TX500,M5,2026-11-01 12:00:00,2026-11-01 12:00:00,2026-11-01 12:00:00,其他,消费,甲,商品,500.00,支出,交易成功,0,-20.00,,已支出',
      'TX501,M6,2026-11-01 13:00:00,2026-11-01 13:00:00,2026-11-01 13:00:00,其他,消费,甲,商品,500.00,支出,交易成功,0,600.00,,已支出',
    ]), { material: { materialId: 'lbad' } });
    assert.ok(pBadRef.errors.some((e) => e.code === 'refund_column_amount_negative_not_allowed'));
    assert.ok(pBadRef.reviewHints.some((h) => h.kind === 'refund_column_exceeds_original'));

    // 13f. 公式单元格核查：身份前导行、币种列、成功退款列含公式全部禁止并入待核
    const formulaAuditXlsx = buildSyntheticXlsx({
      sheets: [{
        name: '旧版记录',
        rows: [
          { rowNum: 1, cells: ['支付宝交易记录'] },
          { rowNum: 2, cells: [{ type: 'str', v: '支付宝账号：[f@example.com]', f: 'CONCAT("支付宝账号：[f@example.com]")' }] },
          { rowNum: 3, cells: ['交易号', '商家订单号', '交易创建时间', '付款时间', '最近修改时间', '交易来源地', '类型', '交易对方', '商品名称', '金额（元）', '收/支', '交易状态', '服务费（元）', '成功退款（元）', '备注', '资金状态', '币种'] },
          { rowNum: 4, cells: ['TXF1', 'MF1', '2026-11-01 12:00:00', '2026-11-01 12:00:00', '2026-11-01 12:00:00', '其他', '消费', '甲', '商品', '500.00', '支出', '交易成功', '0', { type: 'n', v: '200.00', f: '100+100' }, '', '已支出', 'CNY'] },
          { rowNum: 5, cells: ['TXF2', 'MF2', '2026-11-01 13:00:00', '2026-11-01 13:00:00', '2026-11-01 13:00:00', '其他', '消费', '甲', '商品', '100.00', '支出', '交易成功', '0', '0', '', '已支出', { type: 'str', v: 'CNY', f: '"CNY"' }] },
        ],
      }],
    });
    const pFormAudit = parseWalletStatement(formulaAuditXlsx, { material: { materialId: 'lfa' } });
    assert.equal(pFormAudit.rows.length, 0, '含公式的退款列与币种列绝不得当正常事件放行');
    assert.equal(pFormAudit.errors.filter((e) => e.code === 'formula_cell_forbidden').length, 3, '前导身份公式 + 退款列公式 + 币种列公式共 3 处均须拦截');
  });

  // ---------------------------------------------------------------------------
  // Test 14 (S1): 混合工作簿越范围阻断、相反平台、交换表序、多表同平台、显式选择、重启补件与通用委托不误拦
  // ---------------------------------------------------------------------------
  await test('2B2A-14: S1 混合工作簿越范围阻断与完整平台范围传播（含补件/换序/多表同平台/显式选择/通用放行）', async () => {
    const { createWalletLedgerProcessor, parseWalletStatement } = requireWalletMod();
    const wxSheet = {
      name: '微信表',
      rows: [
        { rowNum: 1, cells: ['微信支付账单明细'] },
        { rowNum: 2, cells: ['微信号：[wx_s1_owner]'] },
        { rowNum: 3, cells: ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)', '支付方式', '当前状态', '交易单号', '商户单号', '备注'] },
        { rowNum: 4, cells: ['2026-12-01 10:00:00', '商户消费', '微信商户A', '商品A', '支出', '¥500.00', '零钱', '支付成功', 'X1', 'M1', '/'] },
      ],
    };
    const wxSheet2 = {
      name: '微信表2',
      rows: [
        { rowNum: 1, cells: ['微信支付账单明细'] },
        { rowNum: 2, cells: ['微信号：[wx_s1_owner]'] },
        { rowNum: 3, cells: ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)', '支付方式', '当前状态', '交易单号', '商户单号', '备注'] },
        { rowNum: 4, cells: ['2026-12-02 10:00:00', '商户消费', '微信商户B', '商品B', '支出', '¥120.00', '零钱', '支付成功', 'X2', 'M2', '/'] },
      ],
    };
    const aliSheet = {
      name: '支付宝表',
      rows: [
        { rowNum: 1, cells: ['支付宝（中国）网络技术有限公司 电子客户回单'] },
        { rowNum: 2, cells: ['支付宝账号：[ali_s1@example.com]'] },
        { rowNum: 3, cells: ['交易时间', '交易分类', '交易对方', '对方账号', '商品说明', '收/支', '金额', '收/付款方式', '交易状态', '交易订单号', '商家订单号', '备注'] },
        { rowNum: 4, cells: ['2026-12-01 11:00:00', '餐饮美食', '支付宝商户B', 'b@example.com', '餐品', '支出', '70.00', '余额', '交易成功', 'TX100', 'MA1', '/'] },
      ],
    };
    const mixedWxFirst = buildSyntheticXlsx({ sheets: [wxSheet, aliSheet] });
    const mixedAliFirst = buildSyntheticXlsx({ sheets: [aliSheet, wxSheet] });
    const pureWxMulti = buildSyntheticXlsx({ sheets: [wxSheet, wxSheet2] });
    const pureWxSingle = buildSyntheticXlsx({ sheets: [wxSheet] });

    // 14a. 混合工作簿 + “请只核对微信账单” -> 阻断 needs_materials (compute=0, files=0) -> 重启不误交 -> 补交纯微信后交付且 CSV 绝无 TX100
    const homeA = makeTmp('s1-mixed-wx-');
    try {
      const clock = { now: Date.parse('2026-12-21T10:00:00+08:00') };
      const counters = { parseTotal: 0, computeTotal: 0 };
      const sends = [];
      const fMap = new Map([
        ['mix1', { bytes: mixedWxFirst, name: '账单汇总.xlsx' }],
        ['wx_clean', { bytes: pureWxSingle, name: '微信纯账单.xlsx' }],
      ]);
      const onebot = {
        async getPrivateFileUrl(_u, id) { const f = fMap.get(id); return f ? { url: `mock://${id}`, bytes: f.bytes, name: f.name } : null; },
        async sendPrivateMsg(_u, m) { sends.push({ kind: 'text', text: String(m || '') }); return { message_id: `s1_t_${sends.length}` }; },
        async uploadPrivateFile(_u, { file, name }) {
          const csvText = Buffer.from(String(file || '').replace(/^base64:\/\//, ''), 'base64').toString('utf8');
          sends.push({ kind: 'file', name, csvText });
          return { file_id: `s1_f_${sends.length}` };
        },
      };
      const baseProc = createWalletLedgerProcessor();
      const wrapProc = () => ({
        ruleVersion: baseProc.ruleVersion,
        async parseMaterial(args) { counters.parseTotal += 1; return baseProc.parseMaterial(args); },
        async computeResult(args) { counters.computeTotal += 1; return baseProc.computeResult(args); },
      });
      let app = makeIsolatedApp(homeA, { roleId: 'cetus', ownerQQ: '100001', clock, onebotMock: onebot });
      app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });
      app.delegationService.registerProcessor(wrapProc());

      await app.qqWs.ingestEvent({
        key: 'private:100001', userId: '100001', sender: '主人', messageId: 's1_m1',
        plain: '[文件:账单汇总.xlsx]', files: [{ name: '账单汇总.xlsx', fileId: 'mix1' }],
        images: [], records: [], forwardIds: [],
      });
      clock.now += 1000;
      await app.qqWs.ingestEvent({
        key: 'private:100001', userId: '100001', sender: '主人', messageId: 's1_m2',
        plain: '请只核对微信账单，把重复的纠正一下，整理成表格给我。',
        files: [], images: [], records: [], forwardIds: [],
      });
      clock.now += 5000;
      await app.scheduler.tick(clock.now);
      clock.now += 5000;
      await app.scheduler.tick(clock.now);

      let dlg = app.delegationService.summary().delegations[0];
      assert.equal(dlg.status, 'needs_materials', '混合工作簿在仅限微信委托下必须保守阻断');
      assert.equal(counters.parseTotal, 1);
      assert.equal(counters.computeTotal, 0, '混合越范围工作簿严禁进入核算');
      assert.equal(sends.filter((s) => s.kind === 'file').length, 0, '混合越范围工作簿严禁交付 CSV');
      assert.ok(dlg.missing.some((x) => x.kind === 'out_of_scope_platform_material' && x.unexpectedPlatforms.includes('alipay')));

      // 重启验证：仍保持 needs_materials，不误核算不误交付
      app.stop();
      app = makeIsolatedApp(homeA, { roleId: 'cetus', ownerQQ: '100001', clock, onebotMock: onebot });
      app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });
      app.delegationService.registerProcessor(wrapProc());
      clock.now += 10_000;
      await app.scheduler.tick(clock.now);
      dlg = app.delegationService.summary().delegations[0];
      assert.equal(dlg.status, 'needs_materials');
      assert.equal(counters.computeTotal, 0);
      assert.equal(sends.filter((s) => s.kind === 'file').length, 0);

      // 补交纯微信文件 -> 自动替代原越范围文件 -> 仅核算微信 50000 分 -> 实际读取 CSV 确认含 X1 且不含 TX100 / alipay
      clock.now += 5000;
      await app.qqWs.ingestEvent({
        key: 'private:100001', userId: '100001', sender: '主人', messageId: 's1_m3',
        plain: '[文件:微信纯账单.xlsx]', files: [{ name: '微信纯账单.xlsx', fileId: 'wx_clean' }],
        images: [], records: [], forwardIds: [],
      });
      clock.now += 5000;
      await app.scheduler.tick(clock.now);
      clock.now += 5000;
      await app.scheduler.tick(clock.now);

      dlg = app.delegationService.summary().delegations[0];
      assert.equal(dlg.status, 'delivered', '补交纯微信账单后应正常交付');
      assert.equal(counters.parseTotal, 2);
      assert.equal(counters.computeTotal, 1);
      const fileSends = sends.filter((s) => s.kind === 'file');
      assert.equal(fileSends.length, 1);
      const csvText = fileSends[0].csvText;
      assert.equal(csvText.includes('X1'), true, '交付 CSV 必须包含获准的微信交易 X1');
      assert.equal(csvText.includes('TX100'), false, '交付 CSV 严禁包含越范围支付宝交易 TX100');
      assert.equal(csvText.includes(',alipay,'), false, '交付 CSV 严禁包含任何 alipay 渠道行');
      assert.equal(app.delegationService.getResultDetails(dlg.delegationId).currencySummaries.CNY.consumptionGrossMinor, 50000);
      app.stop();
    } finally {
      safeRm(homeA);
    }

    // 14b. 交换表序（支付宝在 Sheet1、微信在 Sheet2）、相反平台（只核对支付宝）、显式材料选择 M-代号 -> 均保守阻断
    const s1Cases = [
      { label: 'swapped_sheets_wx_only', buf: mixedAliFirst, text: '请只核对微信账单，把重复的纠正一下，整理成表格给我。', explicit: false },
      { label: 'opposite_platform_ali_only', buf: mixedWxFirst, text: '请只核对支付宝账单，把重复的纠正一下，整理成表格给我。', explicit: false },
      { label: 'explicit_select_mixed_wx_only', buf: mixedWxFirst, text: '请只核对微信账单，使用 {CODE}，把重复的纠正一下，整理成表格给我。', explicit: true },
    ];
    for (const sc of s1Cases) {
      const dir = makeTmp(`s1-${sc.label}-`);
      try {
        const clock = { now: Date.parse('2026-12-21T10:30:00+08:00') };
        const counters = { parseTotal: 0, computeTotal: 0 };
        const sends = [];
        const onebot = {
          async getPrivateFileUrl() { return { url: 'mock://f1', bytes: sc.buf, name: '账单.xlsx' }; },
          async sendPrivateMsg(_u, m) { sends.push({ kind: 'text', text: String(m || '') }); return { message_id: `sc_t_${sends.length}` }; },
          async uploadPrivateFile(_u, { name }) { sends.push({ kind: 'file', name }); return { file_id: `sc_f_${sends.length}` }; },
        };
        const baseProc = createWalletLedgerProcessor();
        const app = makeIsolatedApp(dir, { roleId: 'vela', ownerQQ: '100001', clock, onebotMock: onebot });
        app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });
        app.delegationService.registerProcessor({
          ruleVersion: baseProc.ruleVersion,
          async parseMaterial(args) { counters.parseTotal += 1; return baseProc.parseMaterial(args); },
          async computeResult(args) { counters.computeTotal += 1; return baseProc.computeResult(args); },
        });
        await app.qqWs.ingestEvent({
          key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm1',
          plain: '[文件:账单.xlsx]', files: [{ name: '账单.xlsx', fileId: 'f1' }],
          images: [], records: [], forwardIds: [],
        });
        const stagedCode = app.delegationService.db.prepare('SELECT ref_code FROM work_materials ORDER BY created_at DESC LIMIT 1').get().ref_code;
        clock.now += 1000;
        await app.qqWs.ingestEvent({
          key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm2',
          plain: sc.explicit ? sc.text.replace('{CODE}', stagedCode) : sc.text,
          files: [], images: [], records: [], forwardIds: [],
        });
        clock.now += 5000;
        await app.scheduler.tick(clock.now);
        const dlg = app.delegationService.summary().delegations[0];
        assert.equal(dlg.status, 'needs_materials', `${sc.label} 必须进入 needs_materials`);
        assert.equal(counters.computeTotal, 0, `${sc.label} 绝不进入核算`);
        assert.equal(sends.filter((s) => s.kind === 'file').length, 0, `${sc.label} 绝不交付文件`);
        app.stop();
      } finally {
        safeRm(dir);
      }
    }

    // 14c. 多表同平台（双微信 Sheet）+ 只核对微信 -> 正常放行（500 + 120 = 620元）
    // 14d. 未限定平台的通用委托 + 混合工作簿 -> 正常放行（500 + 70 = 570元），不被误拦
    const allowCases = [
      { label: 'multi_sheet_same_plat', buf: pureWxMulti, text: '请只核对微信账单，把重复的纠正一下，整理成表格给我。', expectedGross: 62000, expectAli: false },
      { label: 'unrestricted_mixed', buf: mixedWxFirst, text: '帮我核对一下这份账单，把重复的纠正一下，整理成表格给我。', expectedGross: 57000, expectAli: true },
    ];
    for (const ac of allowCases) {
      const dir = makeTmp(`s1-${ac.label}-`);
      try {
        const clock = { now: Date.parse('2026-12-21T10:45:00+08:00') };
        const sends = [];
        const onebot = {
          async getPrivateFileUrl() { return { url: 'mock://f1', bytes: ac.buf, name: '账单.xlsx' }; },
          async sendPrivateMsg(_u, m) { sends.push({ kind: 'text', text: String(m || '') }); return { message_id: `ac_t_${sends.length}` }; },
          async uploadPrivateFile(_u, { file, name }) {
            const csvText = Buffer.from(String(file || '').replace(/^base64:\/\//, ''), 'base64').toString('utf8');
            sends.push({ kind: 'file', name, csvText });
            return { file_id: `ac_f_${sends.length}` };
          },
        };
        const app = makeIsolatedApp(dir, { roleId: 'cetus', ownerQQ: '100001', clock, onebotMock: onebot });
        app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });
        app.delegationService.registerProcessor(createWalletLedgerProcessor());
        await app.qqWs.ingestEvent({
          key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm1',
          plain: '[文件:账单.xlsx]', files: [{ name: '账单.xlsx', fileId: 'f1' }],
          images: [], records: [], forwardIds: [],
        });
        clock.now += 1000;
        await app.qqWs.ingestEvent({
          key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm2',
          plain: ac.text, files: [], images: [], records: [], forwardIds: [],
        });
        clock.now += 5000;
        await app.scheduler.tick(clock.now);
        clock.now += 5000;
        await app.scheduler.tick(clock.now);
        const dlg = app.delegationService.summary().delegations[0];
        assert.equal(dlg.status, 'delivered', `${ac.label} 必须正常交付`);
        const det = app.delegationService.getResultDetails(dlg.delegationId);
        assert.equal(det.currencySummaries.CNY.consumptionGrossMinor, ac.expectedGross);
        const csvText = sends.find((s) => s.kind === 'file').csvText;
        assert.equal(csvText.includes('TX100'), ac.expectAli);
        app.stop();
      } finally {
        safeRm(dir);
      }
    }

    // 14e. wallet-adapter computeResult 兜底范围守卫：直接传入越范围材料必须抛 out_of_scope_platform_mixed
    const pMix = parseWalletStatement(mixedWxFirst, { material: { materialId: 'pmix' } });
    const procDirect = createWalletLedgerProcessor();
    await assert.rejects(
      () => procDirect.computeResult({ parsedMaterials: [{ materialId: 'pmix', contentSha256: 'hmix', output: pMix }], allowedPlatforms: ['wechat'] }),
      (e) => e.code === 'out_of_scope_platform_mixed',
    );
  });

  // ---------------------------------------------------------------------------
  // Test 15 (S2): 一般性量词后修饰语、输入/输出/时间/金额/笔数语义区分、歧义澄清与缺件补件检查点复用
  // ---------------------------------------------------------------------------
  await test('2B2A-15: S2 量词后修饰语数量解析、输出/时间/金额隔离、歧义澄清与补件检查点复用', async () => {
    const { parseMaterialRequirements } = await import('../core/work/delegation.js');
    const { createWalletLedgerProcessor } = requireWalletMod();

    // 15a. 通用修饰语与多语义区分矩阵
    const exactCases = [
      ['核对这两份电子账单，整理成一个表格', 2, {}, false],
      ['帮我核对这两份银行账单，整理成表格给我', 2, { bank: 2 }, false],
      ['帮我核对这两份支付流水，整理成表格给我', 2, {}, false],
      ['帮我核对这3份12月份导出的个人消费明细，整理成一张总表', 3, {}, false],
      ['帮我核对这份电子账单，整理成两个表格给我', 1, {}, false],
      ['微信一份、支付宝两份，整理成一个表格', 3, { wechat: 1, alipay: 2 }, false],
      ['微信支付宝各两份，核对成表格给我', 4, { wechat: 2, alipay: 2 }, false],
      ['这两份微信和支付宝账单各一份，整理成一个表格', 2, { wechat: 1, alipay: 1 }, false],
      ['这两份微信和支付宝账单，整理成表格给我', 2, { wechat: 1, alipay: 1 }, false],
      ['核对这3个月的账单，整理成表格给我', 1, {}, false],
      ['核对这两张银行卡的账单，整理成表格给我', 1, { bank: 1 }, false],
      ['核对500元共10笔交易的账单，整理成表格给我', 1, {}, false],
    ];
    for (const [text, expCount, expPlats, expAmb] of exactCases) {
      const r = parseMaterialRequirements(text);
      assert.equal(r.expectedMaterialCount, expCount, `expectedMaterialCount mismatch: ${text}`);
      assert.deepEqual(r.requiredPlatforms, expPlats, `requiredPlatforms mismatch: ${text}`);
      assert.equal(r.quantityAmbiguous, expAmb, `quantityAmbiguous mismatch: ${text}`);
    }

    const ambCases = [
      '帮我核对这几份电子账单，整理成表格给我',
      '帮我核对多份银行账单，整理成表格给我',
      '帮我核对2-3份支付流水，整理成表格给我',
      '帮我核对两三份电子账单，整理成表格给我',
      '帮我核对这两份微信支付宝各两份账单，整理成表格给我',
    ];
    for (const text of ambCases) {
      const r = parseMaterialRequirements(text);
      assert.equal(r.quantityAmbiguous, true, `必须识别为数量歧义并保守澄清: ${text}`);
    }

    // 15b. 完整委托服务链路：“核对这两份电子账单，整理成一个表格” -> 仅 1 份时零核算零交付 -> 重启保留 -> 补第 2 份复用检查点
    const homeB = makeTmp('s2-electronic-');
    try {
      const clock = { now: Date.parse('2026-12-21T11:00:00+08:00') };
      const counters = { parseTotal: 0, computeTotal: 0 };
      const sends = [];
      const f1 = Buffer.from([
        '微信支付账单明细',
        '微信号：[wx_s2_owner]',
        '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
        '2026-12-01 10:00:00,商户消费,商户1,商品1,支出,¥300.00,零钱,支付成功,S2_WX1,S2M1,/',
      ].join('\n'), 'utf8');
      const f2 = Buffer.from([
        '支付宝交易记录明细查询',
        '支付宝账号：[ali_s2@example.com]',
        '交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注',
        '2026-12-01 11:00:00,餐饮美食,商户2,b@example.com,商品2,支出,200.00,余额,交易成功,S2_ALI1,S2M2,/',
      ].join('\n'), 'utf8');
      const fMap = new Map([
        ['f1', { bytes: f1, name: '电子账单1.csv' }],
        ['f2', { bytes: f2, name: '电子账单2.csv' }],
      ]);
      const onebot = {
        async getPrivateFileUrl(_u, id) { const f = fMap.get(id); return f ? { url: `mock://${id}`, bytes: f.bytes, name: f.name } : null; },
        async sendPrivateMsg(_u, m) { sends.push({ kind: 'text', text: String(m || '') }); return { message_id: `s2_t_${sends.length}` }; },
        async uploadPrivateFile(_u, { file, name }) {
          const csvText = Buffer.from(String(file || '').replace(/^base64:\/\//, ''), 'base64').toString('utf8');
          sends.push({ kind: 'file', name, csvText });
          return { file_id: `s2_f_${sends.length}` };
        },
      };
      const baseProc = createWalletLedgerProcessor();
      const wrapProc = () => ({
        ruleVersion: baseProc.ruleVersion,
        async parseMaterial(args) { counters.parseTotal += 1; return baseProc.parseMaterial(args); },
        async computeResult(args) { counters.computeTotal += 1; return baseProc.computeResult(args); },
      });
      let app = makeIsolatedApp(homeB, { roleId: 'cetus', ownerQQ: '100001', clock, onebotMock: onebot });
      app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });
      app.delegationService.registerProcessor(wrapProc());

      await app.qqWs.ingestEvent({
        key: 'private:100001', userId: '100001', sender: '主人', messageId: 's2_m1',
        plain: '[文件:电子账单1.csv]', files: [{ name: '电子账单1.csv', fileId: 'f1' }],
        images: [], records: [], forwardIds: [],
      });
      clock.now += 1000;
      await app.qqWs.ingestEvent({
        key: 'private:100001', userId: '100001', sender: '主人', messageId: 's2_m2',
        plain: '请核对这两份电子账单，把重复的纠正一下，整理成一个表格给我。',
        files: [], images: [], records: [], forwardIds: [],
      });
      clock.now += 5000;
      await app.scheduler.tick(clock.now);
      clock.now += 5000;
      await app.scheduler.tick(clock.now);

      let dlg = app.delegationService.summary().delegations[0];
      assert.equal(dlg.status, 'needs_materials', '仅有 1 份时“这两份电子账单”绝不得误交付');
      assert.equal(dlg.expectedMaterialCount, 2);
      assert.equal(counters.parseTotal, 1);
      assert.equal(counters.computeTotal, 0);
      assert.equal(sends.filter((s) => s.kind === 'file').length, 0);

      // 重启不丢失约束
      app.stop();
      app = makeIsolatedApp(homeB, { roleId: 'cetus', ownerQQ: '100001', clock, onebotMock: onebot });
      app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });
      app.delegationService.registerProcessor(wrapProc());
      clock.now += 10_000;
      await app.scheduler.tick(clock.now);
      dlg = app.delegationService.summary().delegations[0];
      assert.equal(dlg.status, 'needs_materials');
      assert.equal(dlg.expectedMaterialCount, 2);
      assert.equal(counters.parseTotal, 1);
      assert.equal(counters.computeTotal, 0);

      // 补交第 2 份 -> 复用第 1 份解析检查点 (parseTotal=2, computeTotal=1, files=1)
      clock.now += 5000;
      await app.qqWs.ingestEvent({
        key: 'private:100001', userId: '100001', sender: '主人', messageId: 's2_m3',
        plain: '[文件:电子账单2.csv]', files: [{ name: '电子账单2.csv', fileId: 'f2' }],
        images: [], records: [], forwardIds: [],
      });
      clock.now += 5000;
      await app.scheduler.tick(clock.now);
      clock.now += 5000;
      await app.scheduler.tick(clock.now);

      dlg = app.delegationService.summary().delegations[0];
      assert.equal(dlg.status, 'delivered');
      assert.equal(counters.parseTotal, 2, '补件必须复用第 1 份检查点，总解析数为 2');
      assert.equal(counters.computeTotal, 1);
      assert.equal(sends.filter((s) => s.kind === 'file').length, 1);
      const s2CsvText = sends.find((s) => s.kind === 'file').csvText;
      assert.equal(s2CsvText.includes('S2_WX1') && s2CsvText.includes('S2_ALI1'), true, '补件后交付 CSV 必须包含两份电子账单明细');
      const det = app.delegationService.getResultDetails(dlg.delegationId);
      assert.equal(det.currencySummaries.CNY.consumptionGrossMinor, 50000);
      app.stop();
    } finally {
      safeRm(homeB);
    }

    // 15c. 模糊数量表达（“这几份电子账单”）-> 保守澄清，零核算零交付
    const homeAmb = makeTmp('s2-ambiguous-');
    try {
      const clock = { now: Date.parse('2026-12-21T11:30:00+08:00') };
      const counters = { parseTotal: 0, computeTotal: 0 };
      const sends = [];
      const f1 = Buffer.from([
        '微信支付账单明细',
        '微信号：[wx_s2_amb]',
        '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
        '2026-12-01 10:00:00,商户消费,商户1,商品1,支出,¥100.00,零钱,支付成功,S2_A1,S2MA1,/',
      ].join('\n'), 'utf8');
      const onebot = {
        async getPrivateFileUrl() { return { url: 'mock://f1', bytes: f1, name: '电子账单1.csv' }; },
        async sendPrivateMsg(_u, m) { sends.push({ kind: 'text', text: String(m || '') }); return { message_id: `amb_t_${sends.length}` }; },
        async uploadPrivateFile(_u, { name }) { sends.push({ kind: 'file', name }); return { file_id: `amb_f_${sends.length}` }; },
      };
      const app = makeIsolatedApp(homeAmb, { roleId: 'vela', ownerQQ: '100001', clock, onebotMock: onebot });
      app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });
      const baseProc = createWalletLedgerProcessor();
      app.delegationService.registerProcessor({
        ruleVersion: baseProc.ruleVersion,
        async parseMaterial(args) { counters.parseTotal += 1; return baseProc.parseMaterial(args); },
        async computeResult(args) { counters.computeTotal += 1; return baseProc.computeResult(args); },
      });
      await app.qqWs.ingestEvent({
        key: 'private:100001', userId: '100001', sender: '主人', messageId: 'amb_m1',
        plain: '[文件:电子账单1.csv]', files: [{ name: '电子账单1.csv', fileId: 'f1' }],
        images: [], records: [], forwardIds: [],
      });
      clock.now += 1000;
      await app.qqWs.ingestEvent({
        key: 'private:100001', userId: '100001', sender: '主人', messageId: 'amb_m2',
        plain: '帮我核对这几份电子账单，整理成表格给我。',
        files: [], images: [], records: [], forwardIds: [],
      });
      clock.now += 5000;
      await app.scheduler.tick(clock.now);
      const dlg = app.delegationService.summary().delegations[0];
      assert.equal(dlg.status, 'needs_materials', '模糊数量必须保守澄清而非直接按 1 份交付');
      assert.ok(dlg.ambiguity.some((x) => x.reason === 'ambiguous_material_quantity'));
      assert.equal(counters.computeTotal, 0);
      assert.equal(sends.filter((s) => s.kind === 'file').length, 0);
      app.stop();
    } finally {
      safeRm(homeAmb);
    }
  });

  // ---------------------------------------------------------------------------
  // Test 16 (S3): 超长数值型/科学计数法/公式型父订单号与银行流水号保护（含文本型对照与防弱线索回退）
  // ---------------------------------------------------------------------------
  await test('2B2A-16: S3 超长数值型父订单号/银行外部编号/科学计数法/公式保护与文本型对照', async () => {
    const { createWalletLedgerProcessor, parseWalletStatement, WALLET_PARSER_VERSION, WALLET_RULE_VERSION } = requireWalletMod();
    assert.equal(WALLET_PARSER_VERSION, 'wallet-parser-v3');
    assert.equal(WALLET_RULE_VERSION, `wallet-parser-v3+${LEDGER_RULE_VERSION}`);
    const proc = createWalletLedgerProcessor();
    const longParentId = '4200001234567890123456789012';

    const makeParentCaseXlsx = ({ numericParent, withMatchingMchOrder = false, formulaParent = false }) => buildSyntheticXlsx({
      sheets: [{
        name: '微信支付账单',
        rows: [
          { rowNum: 1, cells: ['微信支付账单明细'] },
          { rowNum: 2, cells: ['微信号：[wx_s3_owner]'] },
          { rowNum: 3, cells: ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)', '支付方式', '当前状态', '交易单号', '商户单号', '原交易单号', '备注'] },
          {
            rowNum: 4,
            cells: [
              '2026-12-01 10:00:00', '商户消费', '电子商店', '耳机', '支出', '¥500.00', '零钱', '支付成功',
              { type: 'str', v: longParentId },
              withMatchingMchOrder ? 'MCH_SAME_01' : '',
              '', '/',
            ],
          },
          {
            rowNum: 5,
            cells: [
              '2026-12-02 10:00:00', '退款', '电子商店', '退款-耳机', '收入', '¥200.00', '零钱', '退款成功',
              { type: 'str', v: '4200001234567890123456789099' },
              withMatchingMchOrder ? 'MCH_SAME_01' : '',
              formulaParent
                ? { type: 'str', v: longParentId, f: 'I4' }
                : (numericParent ? { type: 'n', v: longParentId } : { type: 'str', v: longParentId }),
              '/',
            ],
          },
        ],
      }],
    });

    // 16a. 文本型 28 位父订单号 -> 正常自动冲减 20000 分，无待核
    const pText = await proc.parseMaterial({ material: { materialId: 's3_txt', contentSha256: 'h_txt' }, rawBytes: makeParentCaseXlsx({ numericParent: false }) });
    const rText = await proc.computeResult({ parsedMaterials: [{ materialId: 's3_txt', contentSha256: 'h_txt', output: pText }], corrections: [] });
    assert.equal(rText.currencySummaries.CNY.consumptionGrossMinor, 50000);
    assert.equal(rText.currencySummaries.CNY.refundsAppliedMinor, 20000, '可靠文本型 28 位父单号必须正常冲减');
    assert.equal(rText.currencySummaries.CNY.refundPendingMinor, 0);
    assert.equal(rText.pendingReviewItems.length, 0);

    // 16b. 数值型 28 位父订单号（无商户单号）-> 绝不自动冲减，进入待核且保留来源行号
    const pNum = await proc.parseMaterial({ material: { materialId: 's3_num', contentSha256: 'h_num' }, rawBytes: makeParentCaseXlsx({ numericParent: true }) });
    const rNum = await proc.computeResult({ parsedMaterials: [{ materialId: 's3_num', contentSha256: 'h_num', output: pNum }], corrections: [] });
    assert.equal(rNum.currencySummaries.CNY.consumptionGrossMinor, 50000);
    assert.equal(rNum.currencySummaries.CNY.refundsAppliedMinor, 0, '数值型超长父订单号严禁自动冲减退款');
    assert.equal(rNum.currencySummaries.CNY.refundPendingMinor, 20000);
    const parentPrecItem = rNum.pendingReviewItems.find((x) => x.kind === 'tx_id_precision_lost' && x.reason === 'numeric_parent_tx_id_precision_lost');
    assert.ok(parentPrecItem, '必须记录 numeric_parent_tx_id_precision_lost 待核项');
    assert.equal(parentPrecItem.rowIndex, 5);
    assert.equal(parentPrecItem.sheetName, '微信支付账单');
    assert.ok(rNum.pendingReviewItems.some((x) => x.kind === 'refund_parent_missing'));

    // 16c. 数值型父订单号即使同商户同商户单号并存，也绝不可清空后借弱线索自动确认
    const pNumWithMch = await proc.parseMaterial({ material: { materialId: 's3_nm', contentSha256: 'h_nm' }, rawBytes: makeParentCaseXlsx({ numericParent: true, withMatchingMchOrder: true }) });
    const rNumWithMch = await proc.computeResult({ parsedMaterials: [{ materialId: 's3_nm', contentSha256: 'h_nm', output: pNumWithMch }], corrections: [] });
    assert.equal(rNumWithMch.currencySummaries.CNY.refundsAppliedMinor, 0, '父单号精度丢失时严禁回退商户单号自动确认');
    assert.equal(rNumWithMch.currencySummaries.CNY.refundPendingMinor, 20000);
    assert.ok(rNumWithMch.pendingReviewItems.some((x) => x.reason === 'numeric_parent_tx_id_precision_lost'));

    // 16d. 父单号公式单元格（XLSX <f>）与 CSV 科学计数法/公式引用均拦截
    const pFormParent = parseWalletStatement(makeParentCaseXlsx({ numericParent: false, formulaParent: true }), { material: { materialId: 's3_fp' } });
    assert.ok(pFormParent.errors.some((e) => e.code === 'formula_cell_forbidden' && e.rowIndex === 5));
    const rFormParent = await proc.computeResult({ parsedMaterials: [{ materialId: 's3_fp', contentSha256: 'h_fp', output: pFormParent }], corrections: [] });
    assert.equal(rFormParent.currencySummaries.CNY.refundsAppliedMinor, 0);

    const sciParentCsv = Buffer.from([
      '微信支付账单明细',
      '微信号：[wx_s3_csv]',
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,原交易单号,备注',
      `2026-12-01 10:00:00,商户消费,电子商店,耳机,支出,¥500.00,零钱,支付成功,${longParentId},M_CSV_1,,/`,
      '2026-12-02 10:00:00,退款,电子商店,退款-耳机,收入,¥200.00,零钱,退款成功,4200001234567890123456789088,M_CSV_1,4.20000123456789E+27,/',
      '2026-12-02 11:00:00,退款,电子商店,退款-公式,收入,¥100.00,零钱,退款成功,4200001234567890123456789089,M_CSV_1,=I4,/',
    ].join('\n'), 'utf8');
    const pSciCsv = await proc.parseMaterial({ material: { materialId: 's3_sci', contentSha256: 'h_sci' }, rawBytes: sciParentCsv });
    const rSciCsv = await proc.computeResult({ parsedMaterials: [{ materialId: 's3_sci', contentSha256: 'h_sci', output: pSciCsv }], corrections: [] });
    assert.equal(rSciCsv.currencySummaries.CNY.refundsAppliedMinor, 0, '科学计数法与 CSV 公式父单号均不得自动冲减');
    assert.ok(rSciCsv.pendingReviewItems.some((x) => x.reason === 'numeric_parent_tx_id_precision_lost'));
    assert.ok(rSciCsv.pendingReviewItems.some((x) => x.kind === 'formula_cell_forbidden' && x.rowIndex === 6));

    // 16e. 银行外部流水号（bankOrderId -> externalRefId）：数值型 20 位不可触发钱包+银行跨平台去重；文本型 20 位正常跨平台去重
    const longBankRef = '62220212345678901234';
    const makeWxBankXlsx = (numericBank) => buildSyntheticXlsx({
      sheets: [{
        name: '微信',
        rows: [
          { rowNum: 1, cells: ['微信支付账单明细'] },
          { rowNum: 2, cells: ['微信号：[wx_bank_owner]'] },
          { rowNum: 3, cells: ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)', '支付方式', '当前状态', '交易单号', '商户单号', '银行流水号', '备注'] },
          { rowNum: 4, cells: ['2026-12-03 09:00:00', '商户消费', '超市A', '日用品', '支出', '¥500.00', '招行信用卡(8899)', '支付成功', 'WX_B1', 'MB1', numericBank ? { type: 'n', v: longBankRef } : { type: 'str', v: longBankRef }, '/'] },
        ],
      }],
    });
    const bankMirrorParsed = {
      materialId: 's3_bank_side',
      contentSha256: 'h_bank_side',
      output: {
        platform: 'bank',
        container: 'synthetic',
        summary: { totalDataRows: 1, totalRawNonEmptyRows: 1, ignoredMetaRowCount: 0 },
        rows: [{
          sourceChannel: 'bank',
          accountStatus: 'known',
          accountId: 'bank:acct:cmb_8899',
          accountScope: 'personal',
          cardLast4: '8899',
          rawTxId: 'BANK_TX_001',
          merchantOrderId: '',
          externalRefId: longBankRef,
          parentTxId: '',
          eventType: 'expense',
          currency: 'CNY',
          amountMinor: 50000,
          occurredAt: '2026-12-03T09:00:30+08:00',
          rawMerchant: '超市A',
          merchant: '超市A',
          category: 'expense',
          note: '',
          materialId: 's3_bank_side',
          materialCode: 'M-BANK01',
          materialSha256: 'h_bank_side',
          sheetName: 'bank',
          rowIndex: 2,
        }],
        excludedRows: [],
        reviewRows: [],
        errors: [],
        reviewHints: [],
      },
    };
    const pBankNum = await proc.parseMaterial({ material: { materialId: 's3_bn', contentSha256: 'h_bn' }, rawBytes: makeWxBankXlsx(true) });
    assert.equal(pBankNum.rows[0].externalRefId, '', '数值型 20 位银行流水号必须清空 externalRefId 禁止作为强证据');
    assert.equal(pBankNum.rows[0].bankOrderIdPrecisionLost, true);
    const rBankNum = await proc.computeResult({
      parsedMaterials: [{ materialId: 's3_bn', contentSha256: 'h_bn', output: pBankNum }, bankMirrorParsed],
      corrections: [],
    });
    assert.equal(rBankNum.currencySummaries.CNY.consumptionGrossMinor, 100000, '数值型超长银行流水号严禁触发跨平台镜像去重');
    assert.ok(rBankNum.pendingReviewItems.some((x) => x.kind === 'tx_id_precision_lost' && x.reason === 'numeric_bank_order_id_precision_lost'));

    const pBankTxt = await proc.parseMaterial({ material: { materialId: 's3_bt', contentSha256: 'h_bt' }, rawBytes: makeWxBankXlsx(false) });
    assert.equal(pBankTxt.rows[0].externalRefId, longBankRef, '可靠文本型 20 位银行流水号应完整保留');
    const rBankTxt = await proc.computeResult({
      parsedMaterials: [{ materialId: 's3_bt', contentSha256: 'h_bt', output: pBankTxt }, bankMirrorParsed],
      corrections: [],
    });
    assert.equal(rBankTxt.currencySummaries.CNY.consumptionGrossMinor, 50000, '可靠文本型 20 位银行流水号应保持正常跨平台强证据去重');
    assert.equal(rBankTxt.pendingReviewItems.length, 0);
  });

  console.log(`\nPHASE2B2A_WALLET_TESTS_PASSED=${passed} FAILED=${failed}`);
  process.exit(failed ? 1 : 0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runTests();
}
