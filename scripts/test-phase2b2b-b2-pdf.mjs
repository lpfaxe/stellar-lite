/**
 * Phase 2B-2B Stage B2 专项离线验收：
 * 纯本地 PDF 文本账单 & 无文本层扫描件 PDF 读取（零外发、保留页码/来源/金额不确定性）
 *
 * 严格约束：
 * - 绝不调用 tools/media/pdf-deep.js、外部 DeepSeek OCR、云端模型、外部 URL 或下载依赖。
 * - 使用网络拦截探针（覆盖 globalThis.fetch + http/https.request）断言全程 0 次外部请求。
 * - 实际构造标准 PDF 1.4 字节流（多页文本 PDF、无文本层图像扫描 PDF、密码保护 PDF、损坏 PDF），走真实 pdfjs-dist 读取。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createStellarLiteApp } from '../core/app.js';
import { readTabularBuffer } from '../core/work/finance/tabular-reader.js';

/**
 * 构造真实标准 PDF 1.4（支持 UTF-16BE + /ToUnicode Identity CMap，中文/英文/数字/¥ 原生可被 pdfjs-dist 精确提取坐标）
 * @param {{ pages: Array<Array<{ x: number, y: number, text: string }>>, encrypted?: boolean }} opts
 */
export function buildSyntheticTextPdf({ pages = [], encrypted = false } = {}) {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  const toHexUtf16Be = (str) => {
    let hex = '';
    for (let i = 0; i < str.length; i += 1) {
      hex += str.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase();
    }
    return `<${hex}>`;
  };

  // Obj 1: Catalog (placeholder)
  const catalogId = addObj('');
  // Obj 2: Pages (placeholder)
  const pagesId = addObj('');
  // 收集所有使用到的唯一字符，按 1-byte Type1 + /ToUnicode bfchar 标准映射（<= 220 字符，pdfjs-dist 100% 原生精确解码中英文与符号）
  const usedChars = [];
  const charToCode = new Map();
  for (const pageItems of pages) {
    for (const item of pageItems) {
      for (const ch of String(item.text || '')) {
        if (!charToCode.has(ch)) {
          const code = 33 + usedChars.length; // 0x21..0xFE
          if (code > 254) throw new Error('synthetic_pdf_char_limit_exceeded');
          charToCode.set(ch, code);
          usedChars.push(ch);
        }
      }
    }
  }
  const toHexEncoded = (str) => {
    let hex = '';
    for (const ch of String(str || '')) {
      const code = charToCode.get(ch);
      hex += code.toString(16).padStart(2, '0').toUpperCase();
    }
    return `<${hex}>`;
  };
  const bfBlocks = [];
  for (let i = 0; i < usedChars.length; i += 80) {
    const slice = usedChars.slice(i, i + 80);
    const lines = slice.map((ch, idx) => {
      const codeHex = (33 + i + idx).toString(16).padStart(2, '0').toUpperCase();
      const uniHex = ch.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase();
      return `<${codeHex}> <${uniHex}>`;
    });
    bfBlocks.push(`${slice.length} beginbfchar\n${lines.join('\n')}\nendbfchar`);
  }

  // Obj 3: ToUnicode CMap
  const cmapStream = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<00> <FF>',
    'endcodespacerange',
    ...bfBlocks,
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n');
  const cmapBuf = Buffer.from(cmapStream, 'latin1');
  const cmapId = addObj(`<< /Length ${cmapBuf.length} >>\nstream\n${cmapStream}\nendstream`);

  const lastChar = Math.max(33, 33 + usedChars.length - 1);
  const widths = new Array(lastChar - 33 + 1).fill(500).join(' ');
  // Obj 4: Type1 Font with ToUnicode CMap
  const fontId = addObj(`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 33 /LastChar ${lastChar} /Widths [${widths}] /ToUnicode ${cmapId} 0 R >>`);

  const pageIds = [];
  for (const pageItems of pages) {
    const ops = ['BT', '/F1 10 Tf'];
    for (const item of pageItems) {
      if (!String(item.text || '')) continue;
      const x = Number(item.x || 30);
      const y = Number(item.y || 750);
      ops.push(`1 0 0 1 ${x} ${y} Tm ${toHexEncoded(String(item.text || ''))} Tj`);
    }
    ops.push('ET');
    const contentStr = ops.join('\n');
    const contentId = addObj(`<< /Length ${Buffer.byteLength(contentStr, 'latin1')} >>\nstream\n${contentStr}\nendstream`);
    const pageId = addObj(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`);
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  let encryptId = null;
  if (encrypted) {
    encryptId = addObj('<< /Filter /Standard /V 1 /R 2 /Length 40 /P -4 /O <0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF> /U <FEDCBA9876543210FEDCBA9876543210FEDCBA9876543210FEDCBA9876543210> >>');
  }

  const chunks = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets = [0];
  let cursor = chunks[0].length;
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(cursor);
    const entry = Buffer.from(`${i + 1} 0 obj\n${objects[i]}\nendobj\n`, 'latin1');
    chunks.push(entry);
    cursor += entry.length;
  }
  const xrefPos = cursor;
  const xrefLines = [`xref`, `0 ${objects.length + 1}`, '0000000000 65535 f '];
  for (let i = 1; i < offsets.length; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n `);
  }
  const trailerDict = encryptId
    ? `<< /Size ${objects.length + 1} /Root ${catalogId} 0 R /Encrypt ${encryptId} 0 R /ID [<0123456789ABCDEF> <0123456789ABCDEF>] >>`
    : `<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>`;
  const tail = Buffer.from(`${xrefLines.join('\n')}\ntrailer\n${trailerDict}\nstartxref\n${xrefPos}\n%%EOF\n`, 'latin1');
  chunks.push(tail);
  return Buffer.concat(chunks);
}

/**
 * 构造真实无文本层图像扫描 PDF（每页仅含 FlateDecode RGB 图像 XObject，零 BT/ET 文本对象）
 */
export function buildSyntheticScannedPdf({ images = [] } = {}) {
  const objects = [];
  const addObj = (bufOrStr) => {
    objects.push(Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(bufOrStr, 'latin1'));
    return objects.length;
  };
  const catalogId = addObj('');
  const pagesId = addObj('');
  const pageIds = [];

  for (const img of images) {
    const width = Number(img.width) || 320;
    const height = Number(img.height) || 120;
    const rgb = img.rgbBytes || Buffer.alloc(width * height * 3, 255);
    const compressed = zlib.deflateSync(rgb);
    const imgHeader = Buffer.from(
      `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`,
      'latin1',
    );
    const imgObj = Buffer.concat([imgHeader, compressed, Buffer.from('\nendstream', 'latin1')]);
    const imgId = addObj(imgObj);
    const contentStr = `q\n${width} 0 0 ${height} 0 0 cm\n/Im0 Do\nQ\n`;
    const contentId = addObj(`<< /Length ${contentStr.length} >>\nstream\n${contentStr}\nendstream`);
    const pageId = addObj(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>`);
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`, 'latin1');
  objects[pagesId - 1] = Buffer.from(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`, 'latin1');

  const chunks = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets = [0];
  let cursor = chunks[0].length;
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(cursor);
    const head = Buffer.from(`${i + 1} 0 obj\n`, 'latin1');
    const foot = Buffer.from('\nendobj\n', 'latin1');
    chunks.push(head, objects[i], foot);
    cursor += head.length + objects[i].length + foot.length;
  }
  const xrefPos = cursor;
  const xrefLines = [`xref`, `0 ${objects.length + 1}`, '0000000000 65535 f '];
  for (let i = 1; i < offsets.length; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n `);
  }
  const tail = Buffer.from(`${xrefLines.join('\n')}\ntrailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`, 'latin1');
  chunks.push(tail);
  return Buffer.concat(chunks);
}

function makeTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `stellar-p2b2b-b2-${tag}-`));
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

  // 全程外网拦截探针：任何 fetch / http.request / https.request 一律记录并直接拒绝
  let egressCalls = 0;
  const origFetch = globalThis.fetch;
  const origHttpReq = http.request;
  const origHttpsReq = https.request;
  globalThis.fetch = async (url) => { egressCalls += 1; throw new Error(`forbidden_egress_fetch:${url}`); };
  http.request = (...args) => { egressCalls += 1; throw new Error(`forbidden_egress_http:${args[0]}`); };
  https.request = (...args) => { egressCalls += 1; throw new Error(`forbidden_egress_https:${args[0]}`); };

  try {
    const pdfMod = await import('../core/work/finance/pdf-adapter.js');
    const stmtMod = await import('../core/work/finance/statement-processor.js');
    const {
      PDF_PARSER_VERSION,
      PDF_CANDIDATE_FORMATS,
      parsePdfStatement,
      probeLocalPdfCapabilities,
    } = pdfMod;
    const { createStatementLedgerProcessor } = stmtMod;

    // -------------------------------------------------------------------------
    // B2-1: 静态源码零外发核查 + 多页真实文本 PDF（重复表头、页尾合计、跨行摘要、金额不确定性、页码定位）
    // -------------------------------------------------------------------------
    await test('B2-1: 零外发静态/动态断言 + 多页真实文本 PDF（重复表头/页尾合计/跨行摘要/不确定金额/页码保留）', async () => {
      assert.equal(PDF_PARSER_VERSION, 'pdf-local-parser-v2');
      assert.equal(PDF_CANDIDATE_FORMATS.bank_text_pdf.status, 'candidate_unverified_real_export');

      // 静态核查：pdf-adapter.js 严禁引用 tools/media/pdf-deep.js 或 deepseek.com
      const src = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../core/work/finance/pdf-adapter.js'), 'utf8');
      assert.equal(/pdf-deep\.js/i.test(src), false, 'pdf-adapter.js 严禁导入或引用 tools/media/pdf-deep.js');
      assert.equal(/api\.deepseek\.com/i.test(src), false, 'pdf-adapter.js 严禁包含外部 DeepSeek OCR 入口');

      // 构造 2 页真实银行文本 PDF：
      // Page 1: 前导账号 + 表头 + 交易1（100.00 消费 + 跨行摘要） + 页尾合计/页码
      // Page 2: 重复表头 + 交易2（30.00 消费） + 交易3（金额字符不清 ¥12O.00 -> 待核绝不自动入账） + 总计
      const multiPagePdf = buildSyntheticTextPdf({
        pages: [
          [
            { x: 30, y: 800, text: '个人银行账户交易明细（合成PDF文本模板）' },
            { x: 30, y: 780, text: '银行账号：[6222021001009988776]' },
            { x: 30, y: 750, text: '交易时间' }, { x: 130, y: 750, text: '记账日期' }, { x: 200, y: 750, text: '交易摘要' }, { x: 280, y: 750, text: '交易对方' }, { x: 350, y: 750, text: '借方发生额(支出)' }, { x: 420, y: 750, text: '贷方发生额(收入)' }, { x: 480, y: 750, text: '账户余额(元)' }, { x: 540, y: 750, text: '核心流水号' },
            { x: 30, y: 730, text: '2026-12-07 10:00:00' }, { x: 130, y: 730, text: '2026-12-07' }, { x: 200, y: 730, text: 'POS消费' }, { x: 280, y: 730, text: '鲜果超市' }, { x: 350, y: 730, text: '100.00' }, { x: 420, y: 730, text: '' }, { x: 480, y: 730, text: '900.00' }, { x: 540, y: 730, text: 'PDF_BK_01' },
            { x: 200, y: 716, text: '跨行补充摘要：生鲜水果礼盒' },
            { x: 30, y: 80, text: '本页小计：支出 100.00 元' },
            { x: 250, y: 50, text: '第 1 页 / 共 2 页' },
          ],
          [
            { x: 30, y: 750, text: '交易时间' }, { x: 130, y: 750, text: '记账日期' }, { x: 200, y: 750, text: '交易摘要' }, { x: 280, y: 750, text: '交易对方' }, { x: 350, y: 750, text: '借方发生额(支出)' }, { x: 420, y: 750, text: '贷方发生额(收入)' }, { x: 480, y: 750, text: '账户余额(元)' }, { x: 540, y: 750, text: '核心流水号' },
            { x: 30, y: 730, text: '2026-12-08 11:00:00' }, { x: 130, y: 730, text: '2026-12-08' }, { x: 200, y: 730, text: '快捷支付消费' }, { x: 280, y: 730, text: '书店C' }, { x: 350, y: 730, text: '30.00' }, { x: 420, y: 730, text: '' }, { x: 480, y: 730, text: '870.00' }, { x: 540, y: 730, text: 'PDF_BK_02' },
            { x: 30, y: 710, text: '2026-12-08 12:00:00' }, { x: 130, y: 710, text: '2026-12-08' }, { x: 200, y: 710, text: 'POS消费' }, { x: 280, y: 710, text: '药店D' }, { x: 350, y: 710, text: '12O.00' }, { x: 420, y: 710, text: '' }, { x: 480, y: 710, text: '750.00' }, { x: 540, y: 710, text: 'PDF_BK_03' },
            { x: 30, y: 80, text: '合计：共 3 笔' },
            { x: 250, y: 50, text: '第 2 页 / 共 2 页' },
          ],
        ],
      });

      const parsed = await parsePdfStatement(multiPagePdf, { material: { materialId: 'pdf_txt_1' } });
      assert.equal(parsed.container, 'pdf');
      assert.equal(parsed.extractionMode, 'pdf_text');
      assert.equal(parsed.pageCount, 2);
      assert.equal(parsed.rows.length, 2, '第 1 页 100 元 + 第 2 页 30 元入正常行，金额不清的 12O.00 严禁入账');
      assert.equal(parsed.rows[0].pageNumber, 1);
      assert.equal(parsed.rows[0].sheetName, 'page-1');
      assert.ok(parsed.rows[0].note.includes('生鲜水果礼盒'), '跨行摘要必须正确归并至前一条交易');
      assert.equal(parsed.rows[1].pageNumber, 2);
      assert.equal(parsed.rows[1].sheetName, 'page-2');
      assert.ok(parsed.errors.some((e) => e.code === 'pdf_amount_uncertain' && e.pageNumber === 2), '字符不清的金额必须带页码落入待核');

      const proc = createStatementLedgerProcessor();
      const computed = await proc.computeResult({
        parsedMaterials: [{ materialId: 'pdf_txt_1', contentSha256: parsed.materialSha256, output: parsed }],
        corrections: [],
      });
      assert.equal(computed.currencySummaries.CNY.consumptionGrossMinor, 13000, '人工真值：100 + 30 = 130.00 元（不确定行 12O.00 不得计入）');
      assert.equal(computed.approvalStatus, 'provisional_pending_review');
      assert.ok(computed.pendingReviewItems.some((x) => x.reason === 'pdf_amount_uncertain' && x.sheetName === 'page-2'));
      const outCsv = parseOutputCsvBytes(computed.fileBytes);
      assert.ok(outCsv.records.some((r) => r.raw_tx_id === 'PDF_BK_01' && r.sheet === 'page-1'));
      assert.ok(outCsv.records.some((r) => r.raw_tx_id === 'PDF_BK_02' && r.sheet === 'page-2'));
      assert.ok(outCsv.records.some((r) => r.reason === 'pdf_amount_uncertain' && r.sheet === 'page-2'));
      assert.equal(egressCalls, 0, 'PDF 解析与核算全程外部网络调用必须为 0');
    });

    // -------------------------------------------------------------------------
    // B2-2: 密码保护 PDF、损坏 PDF、超页数/超字节限制与无本地 OCR 时扫描件显式失败（绝不当空成功）
    // -------------------------------------------------------------------------
    await test('B2-2: 密码保护/损坏/超页限/无本地 OCR 时扫描 PDF 严格拒绝，绝不把空内容当成功', async () => {
      const encPdf = buildSyntheticTextPdf({ pages: [[{ x: 30, y: 750, text: 'secret' }]], encrypted: true });
      await assert.rejects(() => parsePdfStatement(encPdf, { material: { materialId: 'pdf_enc' } }), (e) => e.code === 'pdf_password_protected');

      const corruptPdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog', 'latin1');
      await assert.rejects(() => parsePdfStatement(corruptPdf, { material: { materialId: 'pdf_bad' } }), (e) => e.code === 'pdf_corrupted');

      const threePagePdf = buildSyntheticTextPdf({
        pages: [
          [{ x: 30, y: 750, text: 'Page 1' }],
          [{ x: 30, y: 750, text: 'Page 2' }],
          [{ x: 30, y: 750, text: 'Page 3' }],
        ],
      });
      await assert.rejects(
        () => parsePdfStatement(threePagePdf, { material: { materialId: 'pdf_lim' }, limits: { maxPages: 2 } }),
        (e) => e.code === 'pdf_page_limit_exceeded',
      );

      // 无文本层真实扫描 PDF，禁用本地 OCR 时必须明确返回 pdf_scan_ocr_unavailable（绝不返回空 rows 成功）
      const scannedPdf = buildSyntheticScannedPdf({ images: [{ width: 200, height: 80 }] });
      await assert.rejects(
        () => parsePdfStatement(scannedPdf, { material: { materialId: 'pdf_scan_noocr' }, enableLocalPpOcr: false }),
        (e) => e.code === 'pdf_scan_ocr_unavailable',
      );

      // 超像素限制保护
      await assert.rejects(
        () => parsePdfStatement(scannedPdf, {
          material: { materialId: 'pdf_scan_pix' },
          limits: { maxImagePixels: 1000 },
          localOcrFn: async () => ({ ok: true, text: '', confidence: 0.99 }),
        }),
        (e) => e.code === 'pdf_image_pixel_limit_exceeded',
      );
      assert.equal(egressCalls, 0);
    });

    // -------------------------------------------------------------------------
    // B2-3: 真实扫描 PDF 提取内嵌页图 + 本地 OCR 钩子不确定性护栏 + 本机真实 PP-OCRv5 探测（若可用则实测）
    // -------------------------------------------------------------------------
    await test('B2-3: 无文本层扫描 PDF 真实提取内嵌 PNG + OCR 置信度与金额不确定性护栏（含本机 PP-OCRv5 探测）', async () => {
      const scannedPdf = buildSyntheticScannedPdf({ images: [{ width: 320, height: 120 }] });
      let receivedPngMagic = false;
      let receivedPage = 0;

      // 3a. 低置信度扫描 OCR -> 绝不自动入账消费，进入 pdf_ocr_uncertain_row 待核
      const parsedLowConf = await parsePdfStatement(scannedPdf, {
        material: { materialId: 'pdf_scan_low' },
        localOcrFn: async ({ pageNumber, pngBytes }) => {
          receivedPage = pageNumber;
          receivedPngMagic = pngBytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
          return {
            ok: true,
            provider: 'local_ocr_hook',
            confidence: 0.72,
            text: [
              '个人银行账户交易明细',
              '银行账号：[6222021001001122334]',
              '交易时间 记账日期 交易摘要 交易对方 借方发生额(支出) 贷方发生额(收入) 账户余额(元) 核心流水号',
              '2026-12-09 09:00:00 2026-12-09 POS消费 便利店E 45.00  955.00 SCAN_LOW_1',
            ].join('\n'),
          };
        },
      });
      assert.equal(receivedPage, 1);
      assert.equal(receivedPngMagic, true, '必须从真实扫描 PDF 提取出合法 PNG 字节');
      assert.equal(parsedLowConf.extractionMode, 'pdf_local_ocr');
      assert.equal(parsedLowConf.rows.length, 0, '低置信度扫描识别绝不得自动入账');
      assert.ok(parsedLowConf.reviewRows.some((r) => r.kind === 'pdf_ocr_uncertain_row' && r.pageNumber === 1));

      // 3b. 高置信度扫描 OCR，一行清晰(60.00) + 一行小数点不清(12,34) -> 仅清晰行入账 6000 分，模糊行入待核
      const parsedHiConf = await parsePdfStatement(scannedPdf, {
        material: { materialId: 'pdf_scan_hi' },
        localOcrFn: async () => ({
          ok: true,
          provider: 'local_ocr_hook',
          confidence: 0.96,
          text: [
            '个人银行账户交易明细',
            '银行账号：[6222021001001122334]',
            '交易时间 记账日期 交易摘要 交易对方 借方发生额(支出) 贷方发生额(收入) 账户余额(元) 核心流水号',
            '2026-12-09 09:00:00 2026-12-09 POS消费 便利店E 60.00 - 940.00 SCAN_HI_1',
            '2026-12-09 10:00:00 2026-12-09 POS消费 药店F 12,34 - 927.66 SCAN_HI_2',
          ].join('\n'),
        }),
      });
      assert.equal(parsedHiConf.rows.length, 1);
      assert.equal(parsedHiConf.rows[0].amountMinor, 6000);
      assert.equal(parsedHiConf.rows[0].pageNumber, 1);
      assert.equal(parsedHiConf.rows[0].extractionMode, 'pdf_local_ocr');
      assert.ok(parsedHiConf.errors.some((e) => e.code === 'pdf_amount_uncertain' && e.pageNumber === 1));

      // 3c. 探测本机真实 PP-OCRv5 可用性：若本机(沙箱外)完整可用则用 PIL 真实渲染账单图封装为扫描 PDF 跑真实本地 PP-OCRv5！
      const cap = await probeLocalPdfCapabilities();
      console.log(`PDF_LOCAL_CAPABILITIES=${JSON.stringify(cap)}`);
      if (cap.localPpOcrAvailable) {
        const tmpImgDir = makeTmp('real-ppocr');
        try {
          const rgbFile = path.join(tmpImgDir, 'page.rgb');
          const pyScript = [
            'from PIL import Image, ImageDraw, ImageFont',
            'import sys',
            'img = Image.new("RGB", (900, 260), (255, 255, 255))',
            'draw = ImageDraw.Draw(img)',
            'font = None',
            'for p in [r"C:/Windows/Fonts/msyh.ttc", r"C:/Windows/Fonts/simsun.ttc", r"C:/Windows/Fonts/arial.ttf"]:',
            '    try:',
            '        font = ImageFont.truetype(p, 24)',
            '        break',
            '    except Exception:',
            '        pass',
            'if font is None: font = ImageFont.load_default()',
            'draw.text((20, 20), "BANK STATEMENT 6222021001009988776", fill=(0,0,0), font=font)',
            'draw.text((20, 70), "2026-12-09 09:00:00 POS 100.00", fill=(0,0,0), font=font)',
            'open(sys.argv[1], "wb").write(img.tobytes())',
          ].join('\n');
          execFileSync(cap.pythonPath, ['-c', pyScript, rgbFile], { timeout: 15_000, windowsHide: true });
          const rgbBytes = fs.readFileSync(rgbFile);
          const realScanPdf = buildSyntheticScannedPdf({ images: [{ width: 900, height: 260, rgbBytes }] });
          const realOcrProbe = await pdfMod.extractPdfPagesLocal(realScanPdf, { enableLocalPpOcr: true });
          assert.equal(realOcrProbe.extractionMode, 'pdf_local_ocr');
          assert.equal(realOcrProbe.pages.length, 1);
          assert.ok(realOcrProbe.pages[0].rawText.includes('2026') || realOcrProbe.pages[0].rawText.includes('100'), `真实本地 PP-OCRv5 应识别出渲染内容，实得: ${realOcrProbe.pages[0].rawText}`);
          console.log(`REAL_LOCAL_PPOCR_VERIFIED=true provider=${realOcrProbe.ocrProvider} conf=${realOcrProbe.pages[0].ocrConfidence}`);
        } finally {
          safeRm(tmpImgDir);
        }
      }
      assert.equal(egressCalls, 0, '真实本地 PP-OCRv5 全程外部网络请求必须为 0');
    });

    // -------------------------------------------------------------------------
    // B2-4: 端到端委托接入：发送文本 PDF 银行账单 + 一次委托 -> 零追问自主交付 + 范围校验
    // -------------------------------------------------------------------------
    await test('B2-4: 真实文本 PDF 接入 DelegationService 零追问自主交付，不依赖云端 OCR', async () => {
      const dir = makeTmp('pdf-delegation');
      try {
        const clock = { now: Date.parse('2026-12-21T16:00:00+08:00') };
        const sends = [];
        const pdfBytes = buildSyntheticTextPdf({
          pages: [[
            { x: 30, y: 800, text: '个人银行账户交易明细' },
            { x: 30, y: 780, text: '银行账号：[6222021001009988776]' },
            { x: 30, y: 750, text: '交易时间' }, { x: 130, y: 750, text: '记账日期' }, { x: 200, y: 750, text: '交易摘要' }, { x: 280, y: 750, text: '交易对方' }, { x: 350, y: 750, text: '借方发生额(支出)' }, { x: 420, y: 750, text: '贷方发生额(收入)' }, { x: 480, y: 750, text: '账户余额(元)' }, { x: 540, y: 750, text: '核心流水号' },
            { x: 30, y: 730, text: '2026-12-10 10:00:00' }, { x: 130, y: 730, text: '2026-12-10' }, { x: 200, y: 730, text: 'POS消费' }, { x: 280, y: 730, text: '鲜果超市' }, { x: 350, y: 730, text: '88.50' }, { x: 420, y: 730, text: '' }, { x: 480, y: 730, text: '911.50' }, { x: 540, y: 730, text: 'PDF_DLG_01' },
          ]],
        });
        const dataDir = path.join(dir, 'data-cetus');
        fs.mkdirSync(path.join(dataDir, 'state'), { recursive: true });
        fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
        fs.mkdirSync(path.join(dataDir, 'work'), { recursive: true });
        fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
          characterId: 'cetus', ownerQQ: '100001', selfName: 'Cetus',
          snowluma: { enabled: true, targetUin: '900000003' },
          qq: { enabled: true, debounceMs: 0, allowAllWhenEmpty: false, allowPrivates: [], allowGroups: [] },
          autonomy: { enabled: false, quietHours: ['23:30', '08:30'] },
          coordinator: { enabled: false, dryRun: true },
          work: { enabled: true, maxRunsPerDay: 6, delegation: { enabled: true, stagingTtlMs: 3600_000 } },
          memory: { worker: false, model: false }, inbox: { enabled: false }, proactive: { enabled: false }, life: { enabled: false },
          model: { provider: 'mock', model: 'mock', apiKey: 'test-only-placeholder' },
        }, null, 2));

        const app = createStellarLiteApp({ dataDir });
        app.onebot.getPrivateFileUrl = async () => ({ url: 'mock://pdf1', bytes: pdfBytes, name: '银行账单.pdf' });
        app.onebot.sendPrivateMsg = async (_u, m) => { sends.push({ kind: 'text', text: String(m || '') }); return { message_id: `pt_${sends.length}` }; };
        app.onebot.uploadPrivateFile = async (_u, { file, name }) => {
          const csvText = Buffer.from(String(file || '').replace(/^base64:\/\//, ''), 'base64').toString('utf8');
          sends.push({ kind: 'file', name, csvText });
          return { file_id: `pf_${sends.length}` };
        };
        app.delegationService.now = () => clock.now;
        app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });
        app.delegationService.registerProcessor(createStatementLedgerProcessor());

        await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'p1', plain: '[文件:银行账单.pdf]', files: [{ name: '银行账单.pdf', fileId: 'pdf1' }], images: [], records: [], forwardIds: [] });
        clock.now += 1000;
        await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'p2', plain: '请只核对银行账单，把重复的纠正一下，整理成表格给我。', files: [], images: [], records: [], forwardIds: [] });
        clock.now += 5000; await app.scheduler.tick(clock.now);
        clock.now += 5000; await app.scheduler.tick(clock.now);

        const dlg = app.delegationService.summary().delegations[0];
        assert.equal(dlg.status, 'delivered');
        assert.equal(app.delegationService.getResultDetails(dlg.delegationId).currencySummaries.CNY.consumptionGrossMinor, 8850);
        const csvText = sends.find((s) => s.kind === 'file').csvText;
        assert.equal(csvText.includes('PDF_DLG_01'), true);
        assert.equal(csvText.includes('page-1'), true);
        assert.equal(egressCalls, 0);
        app.stop();
      } finally { safeRm(dir); }
    });
  } finally {
    globalThis.fetch = origFetch;
    http.request = origHttpReq;
    https.request = origHttpsReq;
  }

  console.log(`\nPHASE2B2B_B2_TESTS_PASSED=${passed} FAILED=${failed} EGRESS_CALLS=${egressCalls}`);
  process.exit(failed ? 1 : 0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runTests();
}
