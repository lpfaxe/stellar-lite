/**
 * Phase 2B-2A 加固表格容器读取器（纯 Node 内置能力，零新增依赖）
 * - 纯按字节内容识别容器（不信任文件扩展名）
 * - CSV：UTF-8 / UTF-8 BOM / UTF-16 / GBK(GB18030)，RFC 4180 引号/逗号/嵌入换行，精确物理起始行号，拒绝未闭合引号
 * - XLSX：严格 ZIP 中央目录与体积/压缩比/条目/CRC 校验，拒绝路径穿越、加密、宏、外链、XXE；
 *         完整支持 sharedStrings、inlineStr、稀疏列、1900/1904 日期系统、多工作表；
 *         禁止执行公式，保留 cellType/hasFormula/原始数值文本供上层检测长流水号精度丢失。
 */
import {scanZipDirectory,validateZipBudget,inflateBoundedZipEntry} from '../../security/bounded-zip.js';

export const DEFAULT_TABULAR_LIMITS = Object.freeze({
  maxFileBytes: 16 * 1024 * 1024,
  maxZipEntries: 200,
  maxEntryUncompressedBytes: 8 * 1024 * 1024,
  maxTotalUncompressedBytes: 16 * 1024 * 1024,
  maxCompressionRatio: 100,
  maxXmlBytes: 8 * 1024 * 1024,
  maxSheets: 32,
  maxRowsPerSheet: 50_000,
  maxCols: 100,
  maxSharedStrings: 200_000,
});

function makeErr(code, message, extra = {}) {
  const text = message && !String(message).startsWith(`${code}:`) ? `${code}: ${message}` : (message || code);
  return Object.assign(new Error(text), { code, ...extra });
}

function mergeLimits(overrides = {}) {
  const out = { ...DEFAULT_TABULAR_LIMITS };
  if (overrides && typeof overrides === 'object') {
    for (const k of Object.keys(out)) {
      if (overrides[k] !== undefined && Number.isFinite(Number(overrides[k])) && Number(overrides[k]) > 0) {
        out[k] = Number(overrides[k]);
      }
    }
  }
  return out;
}

function isOle2Magic(buf) {
  return buf.length >= 8
    && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0
    && buf[4] === 0xa1 && buf[5] === 0xb1 && buf[6] === 0x1a && buf[7] === 0xe1;
}

function isZipMagic(buf) {
  return buf.length >= 4
    && buf[0] === 0x50 && buf[1] === 0x4b
    && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07);
}

function isBinaryMagic(buf) {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true; // PNG
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // JPEG
  if (buf.length >= 4 && buf.subarray(0, 4).toString('latin1') === 'GIF8') return true; // GIF
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true; // ELF
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return true; // PE/MZ
  return false;
}

function tableZipPolicy(limits){
  return {maxEntryBytes:limits.maxEntryUncompressedBytes,maxTotalBytes:limits.maxTotalUncompressedBytes,maxRatio:limits.maxCompressionRatio,ratioMinBytes:65536};
}
function tableZipError(err){
  if(err?.code==='zip_total_size_exceeded')throw makeErr('zip_uncompressed_limit_exceeded',err.message);
  throw err;
}
function readZipCentralDirectory(buf, limits) {
  try{
    const entries=scanZipDirectory(buf,{maxEntries:limits.maxZipEntries});
    validateZipBudget(entries,tableZipPolicy(limits));
    return entries;
  }catch(err){tableZipError(err)}
}
function inflateZipEntry(buf, entry, limits, tracker) {
  try{return inflateBoundedZipEntry(buf,entry,tableZipPolicy(limits),tracker)}catch(err){tableZipError(err)}
}

function assertSafeXml(xmlBuf, partName, limits) {
  if (xmlBuf.length > limits.maxXmlBytes) {
    throw makeErr('xlsx_xml_too_large', `XML 条目体积超限: ${partName}`);
  }
  const text = xmlBuf.toString('utf8');
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(text)) {
    throw makeErr('xlsx_xxe_forbidden', `XML 含禁止的 DOCTYPE/ENTITY 声明: ${partName}`);
  }
  return text;
}

function decodeXmlEntities(str) {
  let out = String(str ?? '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, key) => {
    if (key[0] === '#') {
      const hex = key[1] === 'x' || key[1] === 'X';
      const code = hex ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    const map = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
    return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : m;
  });
  out = out.replace(/_x([0-9A-Fa-f]{4})_/g, (m, hex) => {
    const code = parseInt(hex, 16);
    if (code === 0x000a) return '\n';
    if (code === 0x000d) return '\r';
    if (code === 0x0009) return '\t';
    return m;
  });
  return out;
}

function parseXmlAttrs(attrStr) {
  const out = {};
  const re = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(String(attrStr || '')))) {
    out[m[1]] = decodeXmlEntities(m[2] !== undefined ? m[2] : (m[3] || ''));
  }
  return out;
}

function colRefToIndex(ref) {
  const m = /^([A-Z]+)\d*$/i.exec(String(ref || '').trim());
  if (!m) return -1;
  let n = 0;
  for (const ch of m[1].toUpperCase()) {
    n = n * 26 + (ch.charCodeAt(0) - 64);
  }
  return n - 1;
}

function isDateFormatCode(formatCode) {
  const cleaned = String(formatCode || '')
    .replace(/"[^"]*"/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\\./g, '');
  return /(?:yyyy|yy|mm|dd|hh|ss|年|月|日|时|分|秒)/i.test(cleaned);
}

const BUILTIN_DATE_NUMFMT_IDS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22,
  27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58,
]);

function parseStylesDateSet(stylesXml) {
  const dateStyleIndexes = new Set();
  if (!stylesXml) return dateStyleIndexes;
  const customDateFmtIds = new Set();
  for (const m of stylesXml.matchAll(/<numFmt\b([^>]*)\/?>/g)) {
    const attrs = parseXmlAttrs(m[1]);
    const id = Number(attrs.numFmtId);
    if (Number.isInteger(id) && isDateFormatCode(attrs.formatCode)) {
      customDateFmtIds.add(id);
    }
  }
  const cellXfsMatch = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(stylesXml);
  if (!cellXfsMatch) return dateStyleIndexes;
  let idx = 0;
  for (const xm of cellXfsMatch[1].matchAll(/<xf\b([^>]*)(?:\/>|>[\s\S]*?<\/xf>)/g)) {
    const attrs = parseXmlAttrs(xm[1]);
    const fmtId = Number(attrs.numFmtId);
    if (BUILTIN_DATE_NUMFMT_IDS.has(fmtId) || customDateFmtIds.has(fmtId)) {
      dateStyleIndexes.add(idx);
    }
    idx += 1;
  }
  return dateStyleIndexes;
}

export function formatExcelSerialDate(serial, date1904 = false) {
  const num = Number(serial);
  if (!Number.isFinite(num) || num < 0 || num > 2_958_466) return '';
  let days = Math.floor(num);
  let secs = Math.round((num - days) * 86_400);
  if (secs >= 86_400) {
    days += 1;
    secs -= 86_400;
  }
  let baseUtcMs;
  if (date1904) {
    baseUtcMs = Date.UTC(1904, 0, 1);
  } else {
    // Excel 1900 闰年缺陷：序列号 >= 60 对应 1899-12-30 + days；1..59 对应 1899-12-31 + days
    baseUtcMs = days >= 60 ? Date.UTC(1899, 11, 30) : Date.UTC(1899, 11, 31);
  }
  const d = new Date(baseUtcMs + days * 86_400_000 + secs * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function parseSharedStrings(ssXml, limits) {
  if (!ssXml) return [];
  const out = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRe.exec(ssXml))) {
    if (out.length >= limits.maxSharedStrings) {
      throw makeErr('xlsx_shared_strings_limit_exceeded', '共享字符串数量超限');
    }
    const cleanSi = m[1].replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, '');
    const parts = [];
    for (const tm of cleanSi.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) {
      parts.push(decodeXmlEntities(tm[1]));
    }
    out.push(parts.join(''));
  }
  return out;
}

function parseRelsMap(relsXml, partName) {
  const relMap = new Map();
  if (!relsXml) return relMap;
  for (const m of relsXml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const attrs = parseXmlAttrs(m[1]);
    const targetMode = String(attrs.TargetMode || '').trim().toLowerCase();
    const relType = String(attrs.Type || '').toLowerCase();
    if (targetMode === 'external' || relType.includes('externallink')) {
      throw makeErr('xlsx_external_links_forbidden', `检测到禁止的外部链接关系: ${partName}`);
    }
    if (attrs.Id && attrs.Target) {
      relMap.set(attrs.Id, attrs.Target);
    }
  }
  return relMap;
}

function resolveXlTarget(target) {
  let clean = String(target || '').trim().replace(/\\/g, '/');
  if (clean.startsWith('/')) clean = clean.slice(1);
  else if (!clean.startsWith('xl/')) clean = `xl/${clean.replace(/^\.\//, '')}`;
  const segs = [];
  for (const s of clean.split('/')) {
    if (!s || s === '.') continue;
    if (s === '..') throw makeErr('zip_path_traversal', `XLSX 关系目标非法上跳: ${target}`);
    segs.push(s);
  }
  const normalized = segs.join('/');
  if (!normalized.startsWith('xl/')) {
    throw makeErr('zip_path_traversal', `XLSX 工作表路径越出 xl/ 目录: ${normalized}`);
  }
  return normalized;
}

function readXlsxWorkbook(rawBytes, entries, limits) {
  // 先校验所有条目路径是否存在宏或外链
  for (const name of entries.keys()) {
    const low = name.toLowerCase();
    if (low.includes('vbaproject') || low.startsWith('xl/macrosheets/')) {
      throw makeErr('xlsx_macro_forbidden', `禁止含宏的 Excel 文件: ${name}`);
    }
    if (low.startsWith('xl/externallinks/')) {
      throw makeErr('xlsx_external_links_forbidden', `禁止含外部链接的 Excel 文件: ${name}`);
    }
  }

  const tracker = { totalBytes: 0 };
  const readXmlPart = (name, required = false) => {
    const e = entries.get(name);
    if (!e) {
      if (required) throw makeErr('xlsx_corrupted', `缺少必需部件: ${name}`);
      return '';
    }
    const buf = inflateZipEntry(rawBytes, e, limits, tracker);
    return assertSafeXml(buf, name, limits);
  };

  const wbXml = readXmlPart('xl/workbook.xml', true);
  const wbRelsXml = readXmlPart('xl/_rels/workbook.xml.rels', false);
  const relMap = parseRelsMap(wbRelsXml, 'xl/_rels/workbook.xml.rels');
  const stylesXml = readXmlPart('xl/styles.xml', false);
  const dateStyleIndexes = parseStylesDateSet(stylesXml);
  const ssXml = readXmlPart('xl/sharedStrings.xml', false);
  const sharedStrings = parseSharedStrings(ssXml, limits);

  const wbPrMatch = /<workbookPr\b([^>]*)\/?>/.exec(wbXml);
  const wbPrAttrs = wbPrMatch ? parseXmlAttrs(wbPrMatch[1]) : {};
  const date1904 = wbPrAttrs.date1904 === '1' || String(wbPrAttrs.date1904 || '').toLowerCase() === 'true';

  const sheetSpecs = [];
  for (const sm of wbXml.matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const attrs = parseXmlAttrs(sm[1]);
    const name = attrs.name || `Sheet${sheetSpecs.length + 1}`;
    const rid = attrs['r:id'] || '';
    sheetSpecs.push({ name, rid });
  }
  if (!sheetSpecs.length) throw makeErr('xlsx_no_sheets', 'XLSX 未包含任何工作表');
  if (sheetSpecs.length > limits.maxSheets) {
    throw makeErr('xlsx_too_many_sheets', `工作表数量超过上限 (${sheetSpecs.length} > ${limits.maxSheets})`);
  }

  const sheets = [];
  for (let sIdx = 0; sIdx < sheetSpecs.length; sIdx += 1) {
    const spec = sheetSpecs[sIdx];
    const relTarget = relMap.get(spec.rid) || `worksheets/sheet${sIdx + 1}.xml`;
    const sheetPath = resolveXlTarget(relTarget);

    // 检查工作表自身 rels 是否含外链
    const baseName = sheetPath.split('/').pop();
    const sheetRelsPath = `xl/worksheets/_rels/${baseName}.rels`;
    if (entries.has(sheetRelsPath)) {
      const sRelsXml = readXmlPart(sheetRelsPath, false);
      parseRelsMap(sRelsXml, sheetRelsPath);
    }

    const wsXml = readXmlPart(sheetPath, false);
    if (!wsXml) {
      sheets.push({ name: spec.name, rows: [] });
      continue;
    }

    const rows = [];
    let lastRowNum = 0;
    const rowRe = /<row\b([^>]*)(?:\/>|>([\s\S]*?)<\/row>)/g;
    let rm;
    while ((rm = rowRe.exec(wsXml))) {
      const rAttrs = parseXmlAttrs(rm[1]);
      const rowBody = rm[2] || '';
      const rowIndex = rAttrs.r && Number.isInteger(Number(rAttrs.r)) && Number(rAttrs.r) > 0
        ? Number(rAttrs.r)
        : (lastRowNum + 1);
      lastRowNum = rowIndex;
      if (!rowBody) continue;
      if (rows.length >= limits.maxRowsPerSheet) {
        throw makeErr('xlsx_row_limit_exceeded', `工作表 ${spec.name} 行数超过上限`);
      }

      const sparseCells = [];
      let maxColIdx = -1;
      let prevColIdx = -1;
      const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
      let cm;
      while ((cm = cellRe.exec(rowBody))) {
        const cAttrs = parseXmlAttrs(cm[1]);
        const cBody = cm[2] || '';
        const colIdx = cAttrs.r ? colRefToIndex(cAttrs.r) : (prevColIdx + 1);
        if (colIdx < 0) continue;
        if (colIdx >= limits.maxCols) {
          throw makeErr('xlsx_col_limit_exceeded', `工作表 ${spec.name} 列数超过上限`);
        }
        prevColIdx = colIdx;

        const hasFormula = /<f(?:\b[^>]*)?>|<f\b[^>]*\/>/.test(cBody);
        const rawType = String(cAttrs.t || '').trim();
        const styleIdx = cAttrs.s !== undefined ? Number(cAttrs.s) : -1;
        const isDateStyle = Number.isInteger(styleIdx) && dateStyleIndexes.has(styleIdx);

        let cellType = rawType || 'n';
        let rawValue = '';
        let text = '';
        let dateText = '';

        if (rawType === 's') {
          const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(cBody);
          const si = vm ? Number(vm[1].trim()) : -1;
          rawValue = si >= 0 && si < sharedStrings.length ? sharedStrings[si] : '';
          text = rawValue;
        } else if (rawType === 'inlineStr') {
          const isMatch = /<is\b[^>]*>([\s\S]*?)<\/is>/.exec(cBody);
          const cleanIs = (isMatch ? isMatch[1] : cBody).replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, '');
          const parts = [];
          for (const tm of cleanIs.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) {
            parts.push(decodeXmlEntities(tm[1]));
          }
          rawValue = parts.join('');
          text = rawValue;
        } else if (rawType === 'str') {
          const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(cBody);
          rawValue = vm ? decodeXmlEntities(vm[1]) : '';
          text = rawValue;
        } else if (rawType === 'b') {
          const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(cBody);
          rawValue = vm && vm[1].trim() === '1' ? 'TRUE' : 'FALSE';
          text = rawValue;
        } else if (rawType === 'e') {
          const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(cBody);
          rawValue = vm ? decodeXmlEntities(vm[1]) : '#ERROR';
          text = rawValue;
        } else {
          cellType = 'n';
          const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(cBody);
          rawValue = vm ? vm[1].trim() : '';
          if (isDateStyle && rawValue !== '' && Number.isFinite(Number(rawValue))) {
            dateText = formatExcelSerialDate(Number(rawValue), date1904);
            text = dateText || rawValue;
          } else {
            text = rawValue;
          }
        }

        if (colIdx > maxColIdx) maxColIdx = colIdx;
        sparseCells.push({ colIdx, cell: { text, rawValue, cellType, isDateStyle, dateText, hasFormula } });
      }

      if (maxColIdx >= 0) {
        const dense = new Array(maxColIdx + 1).fill(null).map(() => ({
          text: '',
          rawValue: '',
          cellType: 'empty',
          isDateStyle: false,
          dateText: '',
          hasFormula: false,
        }));
        for (const sc of sparseCells) dense[sc.colIdx] = sc.cell;
        rows.push({ rowIndex, cells: dense });
      }
    }

    sheets.push({ name: spec.name, rows });
  }

  return {
    container: 'xlsx',
    encoding: 'utf-8',
    date1904,
    sheets,
  };
}

export function decodeTextBufferStrict(rawBytes) {
  if (!Buffer.isBuffer(rawBytes) || rawBytes.length === 0) {
    throw makeErr('file_empty', '文件内容为空');
  }
  // UTF-8 BOM
  if (rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes.subarray(3));
      return { text, encoding: 'utf-8-bom' };
    } catch {
      throw makeErr('encoding_corrupted', 'UTF-8 BOM 文本解码失败');
    }
  }
  // UTF-16LE BOM
  if (rawBytes.length >= 2 && rawBytes[0] === 0xff && rawBytes[1] === 0xfe) {
    try {
      const text = new TextDecoder('utf-16le', { fatal: true }).decode(rawBytes.subarray(2));
      return { text, encoding: 'utf-16le-bom' };
    } catch {
      throw makeErr('encoding_corrupted', 'UTF-16LE 文本解码失败');
    }
  }
  // UTF-16BE BOM
  if (rawBytes.length >= 2 && rawBytes[0] === 0xfe && rawBytes[1] === 0xff) {
    try {
      const text = new TextDecoder('utf-16be', { fatal: true }).decode(rawBytes.subarray(2));
      return { text, encoding: 'utf-16be-bom' };
    } catch {
      throw makeErr('encoding_corrupted', 'UTF-16BE 文本解码失败');
    }
  }
  if (rawBytes.includes(0)) {
    throw makeErr('unsupported_binary_format', '检测到非文本空字节二进制流');
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
    return { text, encoding: 'utf-8' };
  } catch {
    try {
      const text = new TextDecoder('gb18030', { fatal: true }).decode(rawBytes);
      return { text, encoding: 'gb18030' };
    } catch {
      throw makeErr('encoding_corrupted', '无法以 UTF-8 或 GB18030 解码文本');
    }
  }
}

export function parseCsvRecordsStrict(text, limits = DEFAULT_TABULAR_LIMITS) {
  const clean = String(text ?? '');
  const rows = [];
  let line = 1;
  let rowStartLine = 1;
  let row = [];
  let field = '';
  let inQuotes = false;
  let atFieldStart = true;

  const pushCell = () => {
    if (row.length >= limits.maxCols) {
      throw makeErr('csv_col_limit_exceeded', `CSV 第 ${rowStartLine} 行列数超过上限`);
    }
    row.push({
      text: field,
      rawValue: field,
      cellType: 'csv',
      isDateStyle: false,
      dateText: '',
      hasFormula: false,
    });
    field = '';
    atFieldStart = true;
  };

  const pushRow = () => {
    if (rows.length >= limits.maxRowsPerSheet) {
      throw makeErr('csv_row_limit_exceeded', 'CSV 行数超过上限');
    }
    rows.push({ rowIndex: rowStartLine, cells: row });
    row = [];
    rowStartLine = line;
    atFieldStart = true;
  };

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\r') {
          if (clean[i + 1] === '\n') {
            field += '\n';
            i += 1;
          } else {
            field += '\n';
          }
          line += 1;
        } else if (ch === '\n') {
          field += '\n';
          line += 1;
        } else {
          field += ch;
        }
      }
    } else if (ch === '"' && atFieldStart) {
      inQuotes = true;
      atFieldStart = false;
    } else if (ch === ',') {
      pushCell();
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') i += 1;
      line += 1;
      pushCell();
      pushRow();
    } else if (ch === '\n') {
      line += 1;
      pushCell();
      pushRow();
    } else {
      field += ch;
      atFieldStart = false;
    }
  }

  if (inQuotes) {
    throw makeErr('csv_unterminated_quote', `CSV 第 ${rowStartLine} 行存在未闭合引号`, { rowIndex: rowStartLine });
  }
  if (field.length > 0 || row.length > 0) {
    pushCell();
    pushRow();
  }

  return rows;
}

/**
 * 纯按字节内容读取表格容器（支持 CSV 与 XLSX，拒绝一切不安全/不支持容器）
 */
export function readTabularBuffer(rawBytes, { limits: customLimits = {} } = {}) {
  const limits = mergeLimits(customLimits);
  if (!Buffer.isBuffer(rawBytes) || rawBytes.length === 0) {
    throw makeErr('file_empty', '文件内容为空');
  }
  if (rawBytes.length > limits.maxFileBytes) {
    throw makeErr('file_too_large', `文件体积超过上限 (${rawBytes.length} > ${limits.maxFileBytes})`);
  }

  // 1. PDF
  if (rawBytes.length >= 5 && rawBytes.subarray(0, 5).toString('latin1') === '%PDF-') {
    throw makeErr('unsupported_format_pdf', '暂不支持 PDF 账单，请导出 CSV 或 XLSX');
  }
  // 2. OLE2（加密 OOXML 或老式 .xls/.doc）
  if (isOle2Magic(rawBytes)) {
    const encMarker = Buffer.from('EncryptedPackage', 'utf16le');
    const encInfoMarker = Buffer.from('EncryptionInfo', 'utf16le');
    if (rawBytes.includes(encMarker) || rawBytes.includes(encInfoMarker)) {
      throw makeErr('encrypted_xlsx_unsupported', '检测到加密 Excel 文件，请先解密后再提供');
    }
    throw makeErr('unsupported_format_ole2', '不支持老式 OLE2 (.xls/.doc) 格式，请导出 CSV 或 XLSX');
  }
  // 3. 常见二进制图像/可执行文件
  if (isBinaryMagic(rawBytes)) {
    throw makeErr('unsupported_binary_format', '不支持该二进制文件格式');
  }
  // 4. ZIP / OOXML 容器
  if (isZipMagic(rawBytes)) {
    const entries = readZipCentralDirectory(rawBytes, limits);
    if (entries.has('xl/workbook.xml')) {
      return readXlsxWorkbook(rawBytes, entries, limits);
    }
    if (entries.has('word/document.xml')) {
      throw makeErr('unsupported_format_docx', '不支持 Word (.docx) 格式，请导出 CSV 或 XLSX');
    }
    if (entries.has('ppt/presentation.xml')) {
      throw makeErr('unsupported_format_pptx', '不支持 PPT (.pptx) 格式');
    }
    throw makeErr('unsupported_format_zip', '暂不支持通用 ZIP 压缩包，请解压后提供 CSV 或 XLSX 账单');
  }

  // 5. HTML 检查（UTF-8 前缀）
  const headAscii = rawBytes.subarray(0, Math.min(rawBytes.length, 512)).toString('latin1').trimStart().toLowerCase();
  if (headAscii.startsWith('<!doctype html') || headAscii.startsWith('<html')) {
    throw makeErr('unsupported_format_html', '不支持 HTML 网页文件，请导出 CSV 或 XLSX 账单');
  }

  // 6. CSV 解码与解析
  const { text, encoding } = decodeTextBufferStrict(rawBytes);
  const rows = parseCsvRecordsStrict(text, limits);
  return {
    container: 'csv',
    encoding,
    date1904: false,
    sheets: [{ name: 'csv', rows }],
  };
}

/**
 * 供 DelegationService 分类阶段使用的轻量安全账单内容嗅探（只读有限字节，绝不抛异常）
 * 支持 UTF-8 / GB18030 CSV 与 XLSX sharedStrings/sheet1 头部探测，用于避免中性文件名或 GBK 编码被误判为无关表格。
 */
function extractHeadTextForSniff(rawBytes) {
  if (!Buffer.isBuffer(rawBytes) || rawBytes.length === 0) return '';
  try {
    if (isZipMagic(rawBytes)) {
      const limits = {
        ...DEFAULT_TABULAR_LIMITS,
        maxEntryUncompressedBytes: 2 * 1024 * 1024,
        maxTotalUncompressedBytes: 4 * 1024 * 1024,
      };
      const entries = readZipCentralDirectory(rawBytes, limits);
      if (!entries.has('xl/workbook.xml')) return '';
      const tracker = { totalBytes: 0 };
      const parts = [];
      const sheetEntries = [...entries.keys()]
        .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
        .sort((a, b) => {
          const na = Number((/\d+/.exec(a) || [0])[0]);
          const nb = Number((/\d+/.exec(b) || [0])[0]);
          return na - nb;
        })
        .slice(0, 10);
      const candidates = ['xl/sharedStrings.xml', ...sheetEntries];
      for (const name of candidates) {
        const e = entries.get(name);
        if (!e) continue;
        const xmlBuf = inflateZipEntry(rawBytes, e, limits, tracker);
        parts.push(xmlBuf.subarray(0, Math.min(xmlBuf.length, 32_768)).toString('utf8'));
      }
      return parts.join('\n');
    }
    if (isOle2Magic(rawBytes) || isBinaryMagic(rawBytes)) return '';
    const sample = rawBytes.subarray(0, Math.min(rawBytes.length, 16_384));
    let decoded = '';
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(sample);
    } catch {
      try {
        decoded = new TextDecoder('gb18030', { fatal: false }).decode(sample);
      } catch {
        decoded = sample.toString('utf8');
      }
    }
    return decoded.split(/\r?\n/).slice(0, 35).join('\n');
  } catch {
    return '';
  }
}

export function sniffLedgerContentSignal(rawBytes, signalRegex) {
  if (!Buffer.isBuffer(rawBytes) || rawBytes.length === 0 || !(signalRegex instanceof RegExp)) {
    return false;
  }
  const headText = extractHeadTextForSniff(rawBytes);
  return Boolean(headText && signalRegex.test(headText));
}

/**
 * 轻量内容平台提示嗅探（仅用于 staging 范围收窄，绝不替代解析后的有效交易来源校验）
 */
export function sniffWalletPlatformFromBytes(rawBytes) {
  const headText = extractHeadTextForSniff(rawBytes);
  if (!headText) return '';
  const hasWx = /微信支付|微信昵称|微信号|交易单号|商户单号/.test(headText);
  const hasAli = /支付宝|交易订单号|商家订单号|收\/付款方式|交易创建时间/.test(headText);
  const hasBank = /借方发生额|贷方发生额|记账日期|核心流水号|网联清算编号|借贷标志|银行账号|借记卡交易流水|个人银行账户交易明细|对方户名/.test(headText);
  const hits = [hasWx ? 'wechat' : '', hasAli ? 'alipay' : '', hasBank ? 'bank' : ''].filter(Boolean);
  if (hits.length > 1) return 'mixed';
  return hits[0] || '';
}
