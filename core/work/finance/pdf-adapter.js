/**
 * Phase 2B-2B Stage B2 纯本地 PDF 财务账单读取适配器（pdf-local-parser-v2）
 *
 * 严格安全与离线红线：
 * - 绝不导入或调用外部深读模块、外部 DeepSeek OCR、任何云端模型或外部 URL。
 * - 绝不发起 fetch / http / https 网络请求，绝不自动下载任何依赖或权重。
 * - 文本型 PDF 使用本机已安装的 pdfjs-dist（纯内存、禁用外部字体/流/远程抓包）提取逐页精确 (x, y) 坐标文本。
 * - 无文本层扫描型 PDF 仅使用纯本地图像提取 + 本机已安装的钉死 SHA-256 的 PP-OCRv5 mobile（私密 stdio 管道）
 *   或调用方显式注入的本地 OCR 钩子；缺少安全本地组件时明确抛出 pdf_scan_ocr_unavailable，绝不把空内容当成功。
 * - 严格保留 pageNumber、sheetName('page-N')、原始行号、提取模式与 OCR 置信度；
 *   数字/符号/小数点不清或低置信度扫描条目绝不自动入账，全部落入待核。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveManagedModelRoot } from '../../media/managed-models.js';
import {
  normalizeCurrency,
  parseMinorUnitsStrict,
} from './money.js';

export const PDF_PARSER_VERSION = 'pdf-local-parser-v2';

export const PDF_CANDIDATE_FORMATS = Object.freeze({
  bank_text_pdf: Object.freeze({
    id: 'bank_text_pdf_v1_candidate',
    platform: 'bank',
    container: 'pdf',
    status: 'candidate_unverified_real_export',
    basis: '基于公开常见银行电子回单/交易明细文本 PDF（多页重复表头、页尾合计、页码、跨行摘要、借/贷双列或单列发生额）的合成候选模板；未经真实私人银行 PDF 实测。',
  }),
  wallet_text_pdf: Object.freeze({
    id: 'wallet_text_pdf_v1_candidate',
    platform: 'mixed',
    container: 'pdf',
    status: 'candidate_unverified_real_export',
    basis: '基于公开常见微信支付/支付宝导出 PDF 文本账单结构的合成候选模板；未经真实私人账单 PDF 实测。',
  }),
  scanned_local_ocr_pdf: Object.freeze({
    id: 'scanned_local_ocr_pdf_v1_candidate',
    platform: 'bank',
    container: 'pdf',
    status: 'candidate_unverified_real_export',
    basis: '无文本层扫描 PDF 经纯本地图像提取与本机 PP-OCRv5 mobile 识别；仅高置信度且金额/时间/归属均清晰的条目可试算入账，其余均转待核。',
  }),
});

export const DEFAULT_PDF_LIMITS = Object.freeze({
  maxFileBytes: 16 * 1024 * 1024,
  maxPages: 50,
  maxExtractedChars: 2_000_000,
  maxImagePixels: 16_000_000,
  maxImageBytes: 16 * 1024 * 1024,
  maxDurationMs: 30_000,
  minOcrConfidence: 0.85,
});

const MEDIALAB_ROOT = resolveManagedModelRoot();
const MEDIALAB_PYTHON = `${MEDIALAB_ROOT}/.venv/Scripts/python.exe`;
const MEDIA_SERVICE_SCRIPT = fileURLToPath(new URL('../../../scripts/media-model-service.py', import.meta.url));
const PINNED_PPOCR_FILES = Object.freeze([
  ['--det-model', `${MEDIALAB_ROOT}/models/ppocr-v5-mobile/ch_PP-OCRv5_det_mobile.onnx`, '4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae'],
  ['--rec-model', `${MEDIALAB_ROOT}/models/ppocr-v5-mobile/ch_PP-OCRv5_rec_mobile.onnx`, '5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5'],
  ['--rec-keys', `${MEDIALAB_ROOT}/models/ppocr-v5-mobile/ppocrv5_dict.txt`, 'd1979e9f794c464c0d2e0b70a7fe14dd978e9dc644c0e71f14158cdf8342af1b'],
]);
const PINNED_PPOCR_TAG = 'ppocr-v5-mobile@v3.10.0';

function sha256Hex(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function makeMaterialCode(materialId) {
  return 'M-' + sha256Hex(String(materialId || 'inline')).slice(0, 6).toUpperCase();
}

function makeErr(code, message, extra = {}) {
  const text = message && !String(message).startsWith(`${code}:`) ? `${code}: ${message}` : (message || code);
  return Object.assign(new Error(text), { code, ...extra });
}

let cachedPdfJs = null;
async function loadLocalPdfJsOnly() {
  if (cachedPdfJs) return cachedPdfJs;
  try {
    cachedPdfJs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    return cachedPdfJs;
  } catch (err) {
    throw makeErr('pdf_local_parser_unavailable', `本机 pdfjs-dist 不可用: ${err?.message || err}`, {
      installsPerformed: false,
      externalCalls: 0,
    });
  }
}

async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (c) => h.update(c));
    rs.on('end', () => resolve(h.digest('hex')));
    rs.on('error', reject);
  });
}

export async function probeLocalPdfCapabilities() {
  let pdfjsAvailable = false;
  try {
    await loadLocalPdfJsOnly();
    pdfjsAvailable = true;
  } catch {
    pdfjsAvailable = false;
  }

  let localPpOcrAvailable = false;
  let ppOcrReason = '';
  try {
    if (!MEDIALAB_ROOT) { ppOcrReason = 'ppocr_model_root_not_configured'; throw new Error(ppOcrReason); }
    fs.accessSync(MEDIALAB_PYTHON, fs.constants.R_OK);
    fs.accessSync(MEDIA_SERVICE_SCRIPT, fs.constants.R_OK);
    for (const [, filePath, expectedSha] of PINNED_PPOCR_FILES) {
      fs.accessSync(filePath, fs.constants.R_OK);
      const actual = await sha256File(filePath);
      if (actual !== expectedSha) {
        ppOcrReason = 'ppocr_model_hash_mismatch';
        throw new Error(ppOcrReason);
      }
    }
    localPpOcrAvailable = true;
  } catch (err) {
    if (!ppOcrReason) ppOcrReason = err?.code === 'EACCES' || err?.code === 'EPERM' ? 'ppocr_sandbox_access_denied' : 'ppocr_runtime_or_models_missing';
    localPpOcrAvailable = false;
  }

  return {
    pdfjsAvailable,
    localPpOcrAvailable,
    ppOcrReason: localPpOcrAvailable ? 'ready' : ppOcrReason,
    pythonPath: localPpOcrAvailable ? MEDIALAB_PYTHON : '',
    modelTag: localPpOcrAvailable ? PINNED_PPOCR_TAG : '',
    externalOcrAllowed: false,
    installsPerformed: false,
  };
}

async function runLocalPpOcrStdio(pngBytes, timeoutMs) {
  if (!MEDIALAB_ROOT) throw makeErr('pdf_scan_ocr_unavailable', '请配置 STELLAR_MEDIA_MODEL_ROOT');
  const args = [
    '-I', '-B', '-u',
    MEDIA_SERVICE_SCRIPT,
    '--stdio',
    '--provider', 'ppocr-v5',
    '--threads', '2',
    '--model-tag', PINNED_PPOCR_TAG,
  ];
  for (const [flag, filePath] of PINNED_PPOCR_FILES) {
    args.push(flag, filePath);
  }

  return new Promise((resolve, reject) => {
    const child = spawn(MEDIALAB_PYTHON, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(makeErr('pdf_ocr_timeout', '本地 PP-OCRv5 识别超时'));
    }, Math.max(5000, timeoutMs));

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(makeErr('pdf_scan_ocr_unavailable', `本地 PP-OCRv5 启动失败: ${err?.message || err}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const firstLine = stdout.trim().split(/\r?\n/).find(Boolean) || '';
      if (!firstLine) {
        reject(makeErr('pdf_scan_ocr_unavailable', `本地 PP-OCRv5 无输出 (exit=${code}): ${stderr.slice(0, 200)}`));
        return;
      }
      try {
        const parsed = JSON.parse(firstLine);
        if (!parsed.ok) {
          reject(makeErr('pdf_ocr_failed', String(parsed.error || 'ppocr_failed')));
          return;
        }
        resolve({
          ok: true,
          provider: `local:${parsed.model || PINNED_PPOCR_TAG}`,
          text: String(parsed.text || ''),
          confidence: Number(parsed.confidence ?? 0),
        });
      } catch (e) {
        reject(makeErr('pdf_ocr_failed', `本地 PP-OCRv5 响应解析失败: ${e?.message || e}`));
      }
    });

    const reqLine = JSON.stringify({ imageBase64: pngBytes.toString('base64') }) + '\n';
    child.stdin.end(reqLine, 'utf8');
  });
}

// ---------------- 逐页本地提取（文本层优先，无文本层走纯本地扫描 OCR） ----------------

function clusterTextItemsToLines(items, pageNumber) {
  const positioned = [];
  for (const it of items || []) {
    const str = String(it?.str ?? '').replace(/\uFEFF/g, '');
    if (!str.trim()) continue;
    const x = Array.isArray(it.transform) && Number.isFinite(it.transform[4]) ? Number(it.transform[4]) : 0;
    const y = Array.isArray(it.transform) && Number.isFinite(it.transform[5]) ? Number(it.transform[5]) : 0;
    positioned.push({ x, y, str: str.trim() });
  }
  positioned.sort((a, b) => (b.y - a.y) || (a.x - b.x));

  const lines = [];
  for (const item of positioned) {
    let target = null;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (Math.abs(lines[i].y - item.y) <= 3.5) {
        target = lines[i];
        break;
      }
      if (lines[i].y - item.y > 10) break;
    }
    if (!target) {
      target = { pageNumber, y: item.y, items: [] };
      lines.push(target);
    }
    target.items.push(item);
  }

  return lines.map((ln, idx) => {
    ln.items.sort((a, b) => a.x - b.x);
    return {
      pageNumber,
      lineIndex: idx + 1,
      y: ln.y,
      items: ln.items,
      text: ln.items.map((x) => x.str).join(' ').trim(),
    };
  });
}

export async function extractPdfPagesLocal(rawBytes, {
  limits: userLimits = {},
  localOcrFn = null,
  enableLocalPpOcr = true,
} = {}) {
  const limits = { ...DEFAULT_PDF_LIMITS, ...userLimits };
  const startedAt = Date.now();
  const checkTimeout = () => {
    if (Date.now() - startedAt > limits.maxDurationMs) {
      throw makeErr('pdf_timeout_exceeded', `本地 PDF 处理超时 (> ${limits.maxDurationMs}ms)`);
    }
  };

  if (!Buffer.isBuffer(rawBytes) || rawBytes.length === 0) {
    throw makeErr('file_empty', 'PDF 内容为空');
  }
  if (rawBytes.length > limits.maxFileBytes) {
    throw makeErr('pdf_file_too_large', `PDF 文件超过大小上限 (${rawBytes.length} > ${limits.maxFileBytes})`);
  }
  if (rawBytes.length < 5 || rawBytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw makeErr('pdf_invalid_header', '文件缺少合法 %PDF- 文件头');
  }

  const pdfjs = await loadLocalPdfJsOnly();
  let doc;
  try {
    doc = await pdfjs.getDocument({
      data: new Uint8Array(rawBytes),
      maxImageSize: limits.maxImagePixels,
      useSystemFonts: false,
      isEvalSupported: false,
      disableFontFace: true,
      disableStream: true,
      disableAutoFetch: true,
      disableRange: true,
      verbosity: 0,
    }).promise;
  } catch (err) {
    const name = String(err?.name || '');
    const msg = String(err?.message || err || '');
    if (name === 'PasswordException' || /password/i.test(msg)) {
      throw makeErr('pdf_password_protected', '不支持受密码保护的加密 PDF，请先解除密码后提供');
    }
    throw makeErr('pdf_corrupted', `PDF 文件损坏或无法解析: ${msg.slice(0, 120)}`);
  }

  try {
    const pageCount = Math.max(0, Number(doc.numPages) || 0);
    if (pageCount === 0) throw makeErr('pdf_empty', 'PDF 不包含任何页面');
    if (pageCount > limits.maxPages) {
      throw makeErr('pdf_page_limit_exceeded', `PDF 页数超过上限 (${pageCount} > ${limits.maxPages})`);
    }

    const pages = [];
    let totalVisibleChars = 0;

    for (let p = 1; p <= pageCount; p += 1) {
      checkTimeout();
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const lines = clusterTextItemsToLines(tc.items || [], p);
      const rawText = lines.map((l) => l.text).join('\n');
      const visible = rawText.replace(/\s+/g, '').length;
      totalVisibleChars += visible;
      if (totalVisibleChars > limits.maxExtractedChars) {
        throw makeErr('pdf_char_limit_exceeded', `PDF 提取字符数超过上限 (${totalVisibleChars} > ${limits.maxExtractedChars})`);
      }
      pages.push({ pageNumber: p, lines, rawText, visibleChars: visible, ocrConfidence: null });
    }

    // Substantial text in another page (or a watermark on this one) cannot
    // establish that a page contains usable statement rows.
    const scans = pages.filter(page => page.visibleChars < 20 ||
      (!page.lines.some(line=>/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}/.test(line.text)) && !page.lines.some(detectPdfHeaderLine)));
    if (!scans.length) return {pageCount, extractionMode:'pdf_text', ocrProvider:'', pages};
    // Render the original page, not a document-wide list of image streams.
    const { createCanvas } = await import('@napi-rs/canvas').catch(() => {
      throw makeErr('pdf_scan_ocr_unavailable','缺少本地 PDF 渲染组件');
    });
    let runner = null;
    let ocrProvider = '';
    if (typeof localOcrFn === 'function') {
      runner = async (img, pageNumber) => localOcrFn({
        pageNumber,
        pngBytes: img.pngBytes,
        width: img.width,
        height: img.height,
        sha256: sha256Hex(img.pngBytes),
      });
      ocrProvider = 'local_ocr_hook';
    } else if (enableLocalPpOcr) {
      const cap = await probeLocalPdfCapabilities();
      if (!cap.localPpOcrAvailable) {
        throw makeErr('pdf_scan_ocr_unavailable', `无文本层扫描 PDF 需要本地 OCR，但本机 PP-OCRv5 不可用 (${cap.ppOcrReason})；严禁调用外部 OCR`, {
          reason: cap.ppOcrReason,
          installsPerformed: false,
          externalCalls: 0,
        });
      }
      runner = async (img) => runLocalPpOcrStdio(img.pngBytes, Math.max(5000, limits.maxDurationMs - (Date.now() - startedAt)));
      ocrProvider = `local:${cap.modelTag}`;
    } else {
      throw makeErr('pdf_scan_ocr_unavailable', '无文本层扫描 PDF 未启用本地 OCR，严禁空内容通过或回退外部 OCR', {
        installsPerformed: false,
        externalCalls: 0,
      });
    }

    for (const {pageNumber} of scans) {
      checkTimeout();
      const original = await doc.getPage(pageNumber);
      const base = original.getViewport({scale:1});
      if (base.width*base.height>limits.maxImagePixels)
        throw makeErr('pdf_image_pixel_limit_exceeded','页图像素超限');
      const scale = Math.min(2.5, Math.sqrt(limits.maxImagePixels/(base.width*base.height))*0.99);
      const viewport = original.getViewport({scale});
      const width = Math.ceil(viewport.width), height = Math.ceil(viewport.height);
      if (!(width>0 && height>0 && width*height<=limits.maxImagePixels && Math.max(width,height)<=16384))
        throw makeErr('pdf_image_pixel_limit_exceeded','页图尺寸超限');
      const canvas = createCanvas(width,height);
      await original.render({canvasContext:canvas.getContext('2d'),viewport}).promise;
      const img = {width,height,pngBytes:canvas.toBuffer('image/png')};
      original.cleanup();
      checkTimeout();
      if(img.pngBytes.length>limits.maxImageBytes) throw makeErr('pdf_image_bytes_limit_exceeded','扫描页超限');
      const ocrRes = await runner(img, pageNumber);
      checkTimeout();
      if (!ocrRes || ocrRes.ok === false) {
        throw makeErr('pdf_ocr_failed', `第 ${pageNumber} 页本地 OCR 失败: ${ocrRes?.error || 'unknown'}`);
      }
      const rawText = String(ocrRes.text || '').trim();
      const conf = Number.isFinite(Number(ocrRes.confidence)) ? Number(ocrRes.confidence) : 0;
      const lines = rawText
        .split(/\r?\n/)
        .map((t) => t.trim())
        .filter(Boolean)
        .map((t, lIdx) => ({
          pageNumber,
          lineIndex: lIdx + 1,
          y: 0,
          items: [{ x: 0, y: 0, str: t }],
          text: t,
        }));
      totalVisibleChars += rawText.length;
      if (totalVisibleChars > limits.maxExtractedChars) throw makeErr('pdf_char_limit_exceeded','OCR 文本超限');
      if (!rawText) throw makeErr('pdf_unreadable_page_'+pageNumber,'无法识别第'+pageNumber+'页');
      pages[pageNumber-1] = {
        pageNumber,
        lines,
        rawText,
        visibleChars: rawText.replace(/\s+/g, '').length,
        ocrConfidence: conf,
      };
      if (ocrRes.provider) ocrProvider = String(ocrRes.provider);
    }

    return {
      pageCount,
      extractionMode: scans.length===pageCount?'pdf_local_ocr':'pdf_mixed',
      ocrProvider,
      pages,
    };
  } finally {
    try { await doc.destroy(); } catch {}
  }
}

// ---------------- PDF 账单行结构化解析与不确定性校验 ----------------

function cleanHeaderToken(raw) {
  return String(raw ?? '')
    .replace(/[\uFEFF\u200B\r\n\t]/g, '')
    .replace(/\s+/g, '')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .trim();
}

function isUncertainAmountToken(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  // 数字与字母混杂（如 12O.00 / 10l.50 / 50.0o）
  if (/\d[OoIlSB]|[OoIl]\d/.test(s)) return true;
  // 连续小数点（如 100..00）或破损逗号小数（如 12,34，非千分位 1,234）
  if (/\.\./.test(s) || /,\d{1,2}(?:[^\d]|$)/.test(s)) return true;
  // 不确定符号
  if (/[?？±~≈□口]/.test(s)) return true;
  return false;
}

const PDF_BANK_ALIASES = Object.freeze({
  txTime: ['交易时间', '交易日期时间', '发生时间'],
  postingDate: ['记账日期', '入账日期', '交易日期'],
  summary: ['交易摘要', '摘要', '交易类型'],
  merchant: ['交易对方', '对方户名', '对手方'],
  debitAmount: ['借方发生额(支出)', '借方发生额(元)', '借方发生额', '支出金额(元)', '支出金额', '支出'],
  creditAmount: ['贷方发生额(收入)', '贷方发生额(元)', '贷方发生额', '收入金额(元)', '收入金额', '收入'],
  amount: ['交易金额(元)', '交易金额', '发生额(元)', '发生额', '金额(元)', '金额'],
  direction: ['借贷标志', '借贷方向', '收支方向', '收/支'],
  balance: ['账户余额(元)', '账户余额', '余额(元)', '余额'],
  currency: ['币种'],
  status: ['交易状态', '记账状态', '状态'],
  rawTxId: ['核心流水号', '银行流水号', '交易流水号', '流水号', '交易单号', '交易订单号'],
  clearingRef: ['网联清算编号', '清算编号', '渠道关联号'],
});

function detectPdfHeaderLine(line) {
  const tokens = line.items.length >= 4
    ? line.items.map((it) => ({ text: cleanHeaderToken(it.str), x: it.x }))
    : line.text.split(/\s+/).filter(Boolean).map((t, i) => ({ text: cleanHeaderToken(t), x: i * 80 }));
  if (tokens.length < 4) return null;

  const colMap = {};
  const anchors = tokens.map((t) => t.x);
  const rawHeaders = {};
  for (const [field, names] of Object.entries(PDF_BANK_ALIASES)) {
    for (const cand of names) {
      const idx = tokens.findIndex((t) => t.text === cand);
      if (idx >= 0) {
        colMap[field] = idx;
        rawHeaders[field] = tokens[idx].text;
        break;
      }
    }
  }
  const hasTime = colMap.txTime !== undefined || colMap.postingDate !== undefined;
  const isDual = colMap.debitAmount !== undefined && colMap.creditAmount !== undefined;
  const isSingle = !isDual && colMap.amount !== undefined;
  if (!hasTime || (!isDual && !isSingle)) return null;

  const platform = /交易单号|微信/.test(line.text)
    ? 'wechat'
    : (/交易订单号|支付宝/.test(line.text) ? 'alipay' : 'bank');

  return {
    platform,
    variant: isDual ? 'pdf_dual_column_v1' : 'pdf_single_amount_v1',
    colMap,
    rawHeaders,
    anchors,
    colCount: tokens.length,
    hasPositionedAnchors: line.items.length >= 4,
  };
}

function mapLineToHeaderCells(line, header) {
  const cells = new Array(header.colCount).fill('');
  if (header.hasPositionedAnchors && line.items.length >= 2) {
    for (const it of line.items) {
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < header.anchors.length; i += 1) {
        const d = Math.abs(it.x - header.anchors[i]);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      cells[bestIdx] = cells[bestIdx] ? `${cells[bestIdx]} ${it.str}` : it.str;
    }
    // 处理 pdfjs-dist 合并相邻交易时间与记账日期列的常见 PDF 现象（如 "2026-12-07 10:00:00 2026-12-07"）
    const tIdx = header.colMap.txTime;
    const pIdx = header.colMap.postingDate;
    if (tIdx !== undefined && pIdx !== undefined && cells[tIdx] && !cells[pIdx]) {
      const pairM = /^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?)\s+(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})$/.exec(cells[tIdx].trim());
      if (pairM) {
        cells[tIdx] = pairM[1];
        cells[pIdx] = pairM[2];
      }
    }
    return cells;
  }
  // OCR 或空格分隔行：按空白拆词并优先把开头 YYYY-MM-DD HH:MM:SS 拼为时间列
  const rawParts = line.text.split(/\s+/).filter(Boolean);
  const merged = [];
  for (let i = 0; i < rawParts.length; i += 1) {
    if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(rawParts[i]) && rawParts[i + 1] && /^\d{1,2}:\d{2}(?::\d{2})?$/.test(rawParts[i + 1])) {
      merged.push(`${rawParts[i]} ${rawParts[i + 1]}`);
      i += 1;
    } else {
      merged.push(rawParts[i]);
    }
  }
  for (let i = 0; i < Math.min(merged.length, header.colCount); i += 1) {
    cells[i] = merged[i];
  }
  return cells;
}

function isPdfFooterOrPageMeta(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  return /^(?:第\s*\d+\s*页|Page\s*\d+|本页小计|页尾合计|合计[:：]|总计[:：]|共\s*\d+\s*笔|打印时间[:：]|导出时间[:：]|[-=─━_*]{5,}$)/i.test(s);
}

function extractPdfAccountId(text) {
  const m = /(?:银行账号|银行卡号|微信号|支付宝账号|账号)\s*[:：]\s*\[([^\]]+)\]|(?:银行账号|银行卡号|微信号|支付宝账号|账号)\s*[:：]\s*([^\s,;，；]+)/i.exec(text);
  if (!m) return null;
  const val = (m[1] || m[2] || '').trim();
  if (!val || val === '/' || val === '-') return null;
  const isWeak = /[*•●×]|·{2,}|[xX]{3,}/.test(val) || val.length < 6;
  return { value: val, weak: isWeak };
}

function parsePdfDate(raw) {
  const s = String(raw || '').trim();
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/.exec(s);
  if (!m) return { iso: '', hasClock: false, dateOnly: '' };
  const dateOnly = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  const hasClock = m[4] !== undefined;
  const iso = `${dateOnly}T${(m[4] || '00').padStart(2, '0')}:${(m[5] || '00').padStart(2, '0')}:${(m[6] || '00').padStart(2, '0')}+08:00`;
  return Number.isFinite(Date.parse(iso)) ? { iso, hasClock, dateOnly } : { iso: '', hasClock: false, dateOnly: '' };
}

function classifyPdfEvent(flowDir, text) {
  if (/(?:冲正|回冲)/.test(text)) return { disposition: 'pending', reviewKind: 'bank_reversal_needs_review', reason: 'pdf_reversal' };
  if (/(?:手续费|年费|管理费)/.test(text) && flowDir === 'debit') return { disposition: 'event', eventType: 'expense', category: 'bank_fee' };
  if (/(?:信用卡还款|自动还款)/.test(text) && flowDir === 'debit') return { disposition: 'event', eventType: 'repayment', category: 'repayment' };
  if (/(?:转账|汇款)/.test(text)) return { disposition: 'pending', reviewKind: 'bank_transfer_needs_review', reason: 'pdf_transfer_needs_review' };
  if (flowDir === 'credit' && /(?:退款|退货)/.test(text)) return { disposition: 'event', eventType: 'refund', category: 'refund' };
  if (flowDir === 'credit' && /(?:工资|薪资|利息|报销|收入)/.test(text)) return { disposition: 'event', eventType: 'income', category: 'income' };
  if (flowDir === 'debit' && /(?:消费|POS|快捷支付|网上支付|扫码|刷卡|财付通|微信|支付宝|扣款)/.test(text)) {
    return { disposition: 'event', eventType: 'expense', category: 'pdf_expense' };
  }
  return { disposition: 'pending', reviewKind: 'bank_category_unknown', reason: `pdf_category_unknown:${flowDir}` };
}

export async function parsePdfStatement(rawBytes, {
  material = {},
  limits: userLimits = {},
  localOcrFn = null,
  enableLocalPpOcr = true,
} = {}) {
  const limits = { ...DEFAULT_PDF_LIMITS, ...userLimits };
  const materialId = String(material.materialId || 'inline');
  const materialSha256 = String(material.contentSha256 || sha256Hex(rawBytes));
  const matCode = makeMaterialCode(materialId);

  const extracted = await extractPdfPagesLocal(rawBytes, { limits, localOcrFn, enableLocalPpOcr });

  const rows = [];
  const balanceSnapshots = [];
  const excludedRows = [];
  const reviewRows = [];
  const errors = [];
  const reviewHints = [];
  const ignoredMetaRows = [];
  const matchedSheets = [];
  const platformsFound = new Set();

  let activeHeader = null;
  let activeAccountStatus = 'unknown';
  let activeAccountId = '';
  let activePlatform = 'bank';
  let lastRow = null;
  let totalDataRows = 0;

  for (const page of extracted.pages) {
    const sheetName = `page-${page.pageNumber}`;
    const pageConf = page.ocrConfidence;
    const isLowConfOcr = pageConf !== null && pageConf < limits.minOcrConfidence;

    const beforeRows = totalDataRows;
    for (const line of page.lines) {
      const txt = line.text;
      if (!txt) continue;

      if (isPdfFooterOrPageMeta(txt)) {
        ignoredMetaRows.push({ kind: 'pdf_footer_or_meta', pageNumber: page.pageNumber, sheetName, rowIndex: line.lineIndex });
        lastRow = null;
        continue;
      }

      const acct = extractPdfAccountId(txt);
      if (acct && !parsePdfDate(txt.split(/\s+/)[0]).iso) {
        if (acct.weak) {
          activeAccountStatus = 'weak';
          activeAccountId = '';
        } else {
          activeAccountStatus = 'known';
          activeAccountId = `${activePlatform}:acct:${acct.value}`;
        }
        ignoredMetaRows.push({ kind: 'section_preamble', pageNumber: page.pageNumber, sheetName, rowIndex: line.lineIndex });
        continue;
      }

      const maybeHeader = detectPdfHeaderLine(line);
      if (maybeHeader) {
        activeHeader = maybeHeader;
        activePlatform = maybeHeader.platform;
        if (activeAccountStatus === 'known' && activeAccountId.includes(':acct:')) {
          const rawVal = activeAccountId.split(':acct:')[1];
          activeAccountId = `${activePlatform}:acct:${rawVal}`;
        }
        platformsFound.add(activePlatform);
        if (!matchedSheets.some((s) => s.sheetName === sheetName && s.platform === activePlatform)) {
          matchedSheets.push({
            sheetName,
            pageNumber: page.pageNumber,
            platform: activePlatform,
            variant: activeHeader.variant,
            headerRowIndex: line.lineIndex,
            accountStatus: activeAccountStatus,
            accountId: activeAccountId,
          });
        }
        lastRow = null;
        continue;
      }

      if (!activeHeader) {
        ignoredMetaRows.push({ kind: 'preamble', pageNumber: page.pageNumber, sheetName, rowIndex: line.lineIndex });
        continue;
      }

      const cells = mapLineToHeaderCells(line, activeHeader);
      const col = activeHeader.colMap;
      const cellStr = (k) => (col[k] !== undefined ? String(cells[col[k]] || '').trim() : '');

      const txT = parsePdfDate(cellStr('txTime'));
      const postT = parsePdfDate(cellStr('postingDate'));
      const hasDate = Boolean(txT.iso || postT.iso);

      // 跨行摘要续行处理：无日期且紧跟在前一条交易后
      if (!hasDate) {
        if (lastRow && lastRow.pageNumber === page.pageNumber) {
          if (isUncertainAmountToken(txt)) {
            errors.push({
              code: 'pdf_amount_uncertain',
              sourceChannel: activePlatform,
              pageNumber: page.pageNumber,
              materialCode: matCode,
              sheetName,
              rowIndex: line.lineIndex,
              detail: `第 ${page.pageNumber} 页第 ${line.lineIndex} 行含不清数字/符号: ${txt.slice(0, 60)}`,
            });
          } else {
            lastRow.note = lastRow.note ? `${lastRow.note} ${txt}` : txt;
            ignoredMetaRows.push({ kind: 'wrapped_summary_continuation', pageNumber: page.pageNumber, sheetName, rowIndex: line.lineIndex });
          }
          continue;
        }
        ignoredMetaRows.push({ kind: 'unclassified_meta', pageNumber: page.pageNumber, sheetName, rowIndex: line.lineIndex });
        continue;
      }

      totalDataRows += 1;
      const occurredAt = txT.iso && txT.hasClock ? txT.iso : (postT.iso || txT.iso);
      const timePrecision = (txT.iso && txT.hasClock) ? 'exact_tx_time' : 'posting_date_only';
      const postingDate = postT.dateOnly || '';

      // 扫描件低置信度护栏：绝不自动入账
      if (isLowConfOcr) {
        reviewRows.push({
          kind: 'pdf_ocr_uncertain_row',
          reason: `local_ocr_low_confidence:${pageConf}`,
          sourceChannel: activePlatform,
          pageNumber: page.pageNumber,
          extractionMode: extracted.extractionMode,
          ocrConfidence: pageConf,
          occurredAt,
          materialCode: matCode,
          sheetName,
          rowIndex: line.lineIndex,
        });
        lastRow = null;
        continue;
      }

      const debitRaw = cellStr('debitAmount');
      const creditRaw = cellStr('creditAmount');
      const amtRaw = cellStr('amount');
      const balRaw = cellStr('balance');

      if ([debitRaw, creditRaw, amtRaw, balRaw].some((x) => isUncertainAmountToken(x))) {
        errors.push({
          code: 'pdf_amount_uncertain',
          sourceChannel: activePlatform,
          pageNumber: page.pageNumber,
          extractionMode: extracted.extractionMode,
          materialCode: matCode,
          sheetName,
          rowIndex: line.lineIndex,
          detail: `第 ${page.pageNumber} 页第 ${line.lineIndex} 行金额数字或小数点不清，禁止自动入账`,
        });
        lastRow = null;
        continue;
      }

      const isEmptyToken = (v) => !v || v === '-' || v === '/' || v === '--';
      let flowDir = '';
      let amountMinor = 0;
      let currency;
      try {
        const code = cellStr('currency');
        currency = col.currency === undefined || /^(人民币|RMB|元)$/i.test(code) ? 'CNY' : normalizeCurrency(code);
        if (currency !== 'CNY' && [debitRaw,creditRaw,amtRaw].some(v=>/^[¥￥]/.test(v)))
          throw makeErr('currency_conflict','货币符号不一致');
        if (activeHeader.variant === 'pdf_dual_column_v1') {
          const dVal = !isEmptyToken(debitRaw) ? parseMinorUnitsStrict(debitRaw.replace(/^[¥￥]/, ''), { currency, allowNegative: false }) : 0;
          const cVal = !isEmptyToken(creditRaw) ? parseMinorUnitsStrict(creditRaw.replace(/^[¥￥]/, ''), { currency, allowNegative: false }) : 0;
          if (dVal > 0 && cVal > 0) throw makeErr('amount_direction_conflict', 'PDF 借贷双列同时为正');
          if (dVal <= 0 && cVal <= 0) throw makeErr('pdf_amount_uncertain', 'PDF 借贷金额为空或 0');
          flowDir = dVal > 0 ? 'debit' : 'credit';
          amountMinor = dVal > 0 ? dVal : cVal;
        } else {
          const cleanA = amtRaw.replace(/^[¥￥]/, '');
          const signed = parseMinorUnitsStrict(cleanA, { currency, allowNegative: true });
          const dirCol = cellStr('direction');
          if (/^(?:借|支出|出|D)$/i.test(dirCol)) flowDir = 'debit';
          else if (/^(?:贷|收入|入|C)$/i.test(dirCol)) flowDir = 'credit';
          else if (cleanA.startsWith('-')) flowDir = 'debit';
          else if (cleanA.startsWith('+')) flowDir = 'credit';
          else throw makeErr('pdf_amount_uncertain', 'PDF 金额缺少明确方向或正负号');
          if ((cleanA.startsWith('-') && flowDir==='credit') || (cleanA.startsWith('+') && flowDir==='debit'))
            throw makeErr('direction_amount_sign_conflict','方向和符号冲突');
          amountMinor = Math.abs(signed);
        }
      } catch (err) {
        errors.push({
          code: err.code || 'pdf_amount_uncertain',
          sourceChannel: activePlatform,
          pageNumber: page.pageNumber,
          extractionMode: extracted.extractionMode,
          materialCode: matCode,
          sheetName,
          rowIndex: line.lineIndex,
          detail: err.message,
        });
        lastRow = null;
        continue;
      }

      const summaryText = cellStr('summary');
      const merchantText = cellStr('merchant');
      const rawTxId = isEmptyToken(cellStr('rawTxId')) ? '' : cellStr('rawTxId');
      const clearingRef = isEmptyToken(cellStr('clearingRef')) ? '' : cellStr('clearingRef');
      const status = cellStr('status');
      if (col.status !== undefined && !/^(交易成功|支付成功|已入账|记账成功|成功|已完成|已结算|正常|入账成功)$/.test(status)) {
        const ref = {sourceChannel:activePlatform, pageNumber:page.pageNumber, currency, amountMinor,
          occurredAt, merchant:merchantText, materialCode:matCode, sheetName, rowIndex:line.lineIndex, rawTxId, status};
        if (/^(交易失败|失败|已撤销|撤销|已取消|扣款失败|转账失败|入账失败)$/.test(status))
          excludedRows.push({...ref, reason:'status_failed_or_cancelled'});
        else reviewRows.push({...ref,kind:'status_unsettled',reason:'pdf_status_unconfirmed'});
        lastRow=null;
        continue;
      }
      const cls = classifyPdfEvent(flowDir, `${summaryText} ${merchantText}`);

      if (cls.disposition === 'pending') {
        reviewRows.push({
          kind: cls.reviewKind,
          reason: cls.reason,
          sourceChannel: activePlatform,
          pageNumber: page.pageNumber,
          extractionMode: extracted.extractionMode,
          currency,
          amountMinor,
          occurredAt,
          merchant: merchantText || summaryText,
          materialCode: matCode,
          sheetName,
          rowIndex: line.lineIndex,
        });
        lastRow = null;
        continue;
      }

      const rec = {
        sourceChannel: activePlatform,
        accountStatus: activeAccountStatus,
        accountId: activeAccountId,
        accountScope: activeAccountStatus === 'known' ? 'personal' : 'unknown_unverified',
        cardLast4: '',
        rawTxId,
        rawTxIdOriginal: rawTxId,
        merchantOrderId: '',
        externalRefId: timePrecision === 'exact_tx_time' ? clearingRef : '',
        parentTxId: '',
        eventType: cls.eventType,
        currency,
        amountMinor,
        occurredAt,
        postingDate,
        timePrecision,
        pageNumber: page.pageNumber,
        extractionMode: extracted.extractionMode,
        ocrConfidence: pageConf,
        rawMerchant: merchantText,
        merchant: merchantText || summaryText,
        category: cls.category,
        note: summaryText && summaryText !== merchantText ? summaryText : '',
        originalStatus: cellStr('status') || '已入账',
        originalRefundStatus: '',
        declaredRefundColMinor: 0,
        declaredRefundColConflict: false,
        materialId,
        materialCode: matCode,
        materialSha256,
        sheetName,
        rowIndex: line.lineIndex,
      };
      rows.push(rec);
      lastRow = rec;

      if (!isEmptyToken(balRaw) && activeAccountStatus === 'known') {
        try {
          const balMinor = parseMinorUnitsStrict(balRaw.replace(/^[¥￥]/, ''), { currency, allowNegative: true });
          balanceSnapshots.push({
            sourceChannel: activePlatform,
            accountStatus: activeAccountStatus,
            accountId: activeAccountId,
            accountScope: 'personal',
            eventType: 'balance_snapshot',
            currency,
            amountMinor: balMinor,
            occurredAt,
            postingDate,
            pageNumber: page.pageNumber,
            merchant: 'PDF账户余额快照',
            category: 'balance_snapshot',
            note: `page:${page.pageNumber}`,
            materialId,
            materialCode: matCode,
            materialSha256,
            sheetName,
            rowIndex: line.lineIndex,
          });
        } catch {
          errors.push({
            code: 'pdf_balance_uncertain',
            sourceChannel: activePlatform,
            pageNumber: page.pageNumber,
            materialCode: matCode,
            sheetName,
            rowIndex: line.lineIndex,
            detail: `第 ${page.pageNumber} 页第 ${line.lineIndex} 行余额无法可靠解析`,
          });
        }
      }
    }
    if (pageConf !== null && totalDataRows === beforeRows)
      throw makeErr('pdf_unreadable_page_'+page.pageNumber,'未识别第'+page.pageNumber+'页的明细');
  }

  if (!matchedSheets.length) {
    throw makeErr('unrecognized_statement_format', '未在本地 PDF 文本中识别到受支持的账单表头（候选格式）');
  }

  const platform = platformsFound.size === 1 ? [...platformsFound][0] : 'mixed';
  return {
    parserVersion: PDF_PARSER_VERSION,
    formatStatus: 'candidate_unverified_real_export',
    platform,
    container: 'pdf',
    encoding: 'pdf',
    extractionMode: extracted.extractionMode,
    ocrProvider: extracted.ocrProvider,
    pageCount: extracted.pageCount,
    materialId,
    materialCode: matCode,
    materialSha256,
    matchedSheets,
    skippedSheets: [],
    ignoredMetaRows,
    rows,
    balanceSnapshots,
    excludedRows,
    reviewRows,
    errors,
    reviewHints,
    summary: {
      platform,
      container: 'pdf',
      extractionMode: extracted.extractionMode,
      pageCount: extracted.pageCount,
      matchedSheetCount: matchedSheets.length,
      totalDataRows,
      rowCount: rows.length,
      balanceSnapshotCount: balanceSnapshots.length,
      excludedCount: excludedRows.length,
      reviewCount: reviewRows.length,
      errorCount: errors.length,
      reviewHintCount: reviewHints.length,
    },
  };
}
