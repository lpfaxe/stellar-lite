import zlib from 'node:zlib';
import path from 'node:path';

// Cetus 产物办公室 M1：只支持固定模板 comparison_matrix v1。
// 外部文字永远当纯文本写；只有本模块生成的固定 COUNTA 统计公式属于可信公式。
export const TEMPLATE_ID = 'comparison_matrix';
export const TEMPLATE_VERSION = 1;
export const EXCELJS_VERSION = '4.4.0';
export const SHEET_NAMES = ['对比矩阵', '统计概览', '说明与来源'];
export const VISUAL_REVIEW_WARNING = '已完成生成库重开、内容与安全结构校验；尚未在真实 Microsoft Excel/WPS 中人工打开验收排版和显示。';
export const OFFICE_TEMPLATES = [{ id: TEMPLATE_ID, version: TEMPLATE_VERSION, title: '对比矩阵', format: 'xlsx', description: '多列结构化对比表：可编辑数据、表头筛选/冻结、隔行样式、可信统计公式和来源页。' }];

export class OfficeError extends Error {
  constructor(message, code = 'office_error') {
    super(message);
    this.name = 'OfficeError';
    this.code = code;
  }
}

const MAX_ROWS = 500;
const MAX_COLS = 20;
const MAX_CELL_CHARS = 4000;
const MAX_PACKAGE_ENTRIES = 2048;
const MAX_PACKAGE_UNCOMPRESSED = 64 * 1024 * 1024;
const MISSING_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const RISK_PREFIX = /^[\s\u0000-\u001f]*[=+\-@]/;

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}
function isDangerousFormulaText(text) { return typeof text === 'string' && RISK_PREFIX.test(text); }
function textValue(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map((x) => String(x?.text ?? '')).join('');
    if (typeof v.text === 'string' && !('formula' in v) && !('sharedFormula' in v)) return v.text;
    if ('result' in v) return textValue(v.result);
  }
  return '';
}
function invalid(message, code = 'office_invalid_spec') { throw new OfficeError(message, code); }
function cleanOneLine(raw, label, max) {
  if (typeof raw !== 'string') invalid(label + ' 必须是字符串');
  if (!raw.isWellFormed()) invalid(label + ' 不是有效的 Unicode 文本');
  if (MISSING_CONTROL.test(raw)) invalid(label + ' 包含不允许的控制字符');
  const s = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) invalid(label + ' 不能为空');
  if (s.length > max) invalid(label + ' 超过 ' + max + ' 个字符');
  return s;
}
function optionalString(raw, label, max) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') invalid(label + ' 必须是字符串');
  if (raw.length > max) invalid(label + ' 超过 ' + max + ' 个字符');
  if (typeof raw.isWellFormed === 'function' && !raw.isWellFormed()) invalid(label + ' 不是有效的 Unicode 文本');
  if (MISSING_CONTROL.test(raw)) invalid(label + ' 包含不允许的控制字符');
  return raw;
}
function textList(raw, label, maxItems, maxChars) {
  if (raw === undefined || raw === null) return [];
  const list = typeof raw === 'string' ? [raw] : raw;
  if (!Array.isArray(list)) invalid(label + ' 必须是字符串或字符串数组');
  if (list.length > maxItems) invalid(label + ' 最多 ' + maxItems + ' 项');
  return list.map((x, i) => {
    const s = optionalString(x, label + '[' + i + ']', maxChars);
    return s.trim() ? s : null;
  }).filter((x) => x !== null);
}
function normalizeSources(raw) {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length > 30) invalid('sources 最多 30 项');
  return list.map((x, i) => {
    if (typeof x === 'string') {
      const s = optionalString(x, 'sources[' + i + ']', 1200).trim();
      if (!s) invalid('sources[' + i + '] 不能为空');
      return s;
    }
    if (!isPlainObject(x)) invalid('sources[' + i + '] 必须是字符串或 {label,url} 对象');
    const labelRaw = x.label ?? x.title ?? '';
    const urlRaw = x.url ?? x.link ?? '';
    const label = optionalString(labelRaw, 'sources[' + i + '].label', 500).trim();
    const url = optionalString(urlRaw, 'sources[' + i + '].url', 1000).trim();
    if (!label && !url) invalid('sources[' + i + '] 的 label/url 不能同时为空');
    if (/^(javascript|vbscript|data|file|cmd|powershell):/i.test(url)) invalid('sources[' + i + '].url 协议不被允许');
    return label && url ? label + ' — ' + url : (label || url);
  });
}

function normalizeComparisonSpec(raw) {
  if (!isPlainObject(raw)) invalid('create 需要 spec 对象');
  const template = raw.template ?? raw.kind ?? TEMPLATE_ID;
  if (template !== TEMPLATE_ID) invalid('M1 仅支持 template=comparison_matrix', 'office_template_unsupported');
  const templateVersion = Number(raw.templateVersion ?? raw.template_version ?? TEMPLATE_VERSION);
  if (!Number.isInteger(templateVersion) || templateVersion !== TEMPLATE_VERSION) invalid('M1 仅支持 comparison_matrix v1', 'office_template_unsupported');
  const title = cleanOneLine(raw.title, 'title', 120);
  const subtitle = raw.subtitle === undefined || raw.subtitle === null || raw.subtitle === '' ? '' : cleanOneLine(raw.subtitle, 'subtitle', 260);
  const data = raw.data !== undefined ? raw.data : raw;
  if (!isPlainObject(data)) invalid('data 必须是对象');
  const rawColumns = data.columns ?? raw.columns;
  const rawRows = data.rows ?? raw.rows;
  if (!Array.isArray(rawColumns) || rawColumns.length < 1 || rawColumns.length > MAX_COLS) invalid('columns 必须为 1–' + MAX_COLS + ' 列的数组');
  if (!Array.isArray(rawRows) || rawRows.length < 1 || rawRows.length > MAX_ROWS) invalid('rows 必须为 1–' + MAX_ROWS + ' 行的数组');
  const seenKeys = new Set();
  const columns = rawColumns.map((c, i) => {
    if (!isPlainObject(c)) invalid('columns[' + i + '] 必须是对象');
    const key = typeof c.key === 'string' ? c.key : '';
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(key)) invalid('columns[' + i + '].key 必须是以字母/下划线开头的 1–40 位字段名');
    if (seenKeys.has(key)) invalid('columns 包含重复 key: ' + key);
    seenKeys.add(key);
    const label = cleanOneLine(c.label, 'columns[' + i + '].label', 120);
    let width;
    if (c.width !== undefined && c.width !== null) {
      width = Number(c.width);
      if (!Number.isFinite(width) || width < 8 || width > 60) invalid('columns[' + i + '].width 必须在 8–60 之间');
    } else {
      const guess = Math.max(14, Math.min(34, [...label].reduce((n, ch) => n + (ch.codePointAt(0) > 255 ? 2 : 1), 0) + 6));
      width = guess;
    }
    const wrap = c.wrap !== false;
    return { key, label, width, wrap };
  });
  const allowed = new Set(columns.map((c) => c.key));
  const rows = rawRows.map((r, ri) => {
    if (!isPlainObject(r)) invalid('rows[' + ri + '] 必须是对象');
    for (const k of Object.keys(r)) if (!allowed.has(k)) invalid('rows[' + ri + '] 含未声明字段: ' + k);
    const normalized = {};
    for (const c of columns) {
      let v = r[c.key];
      if (v === undefined || v === null || v === '') { normalized[c.key] = null; continue; }
      if (typeof v === 'string') {
        if (v.length > MAX_CELL_CHARS) invalid('rows[' + ri + '].' + c.key + ' 超过单格 ' + MAX_CELL_CHARS + ' 字符');
        if (typeof v.isWellFormed === 'function' && !v.isWellFormed()) invalid('rows[' + ri + '].' + c.key + ' 不是有效 Unicode 文本');
        if (MISSING_CONTROL.test(v)) invalid('rows[' + ri + '].' + c.key + ' 含不允许的控制字符');
        normalized[c.key] = v;
      } else if (typeof v === 'number') {
        if (!Number.isFinite(v)) invalid('rows[' + ri + '].' + c.key + ' 必须是有限数字');
        normalized[c.key] = Object.is(v, -0) ? 0 : v;
      } else if (typeof v === 'boolean') {
        normalized[c.key] = v;
      } else {
        invalid('rows[' + ri + '].' + c.key + ' 只允许字符串、有限数字、布尔或空值');
      }
    }
    return normalized;
  });
  let summaryRaw = raw.summary ?? data.summary;
  if (summaryRaw !== undefined && typeof summaryRaw !== 'string') {
    if (!Array.isArray(summaryRaw)) invalid('summary 必须是字符串或字符串数组');
    summaryRaw = summaryRaw.flatMap((x) => typeof x === 'string' ? x.split(/\r?\n/) : [x]);
  }
  const summary = textList(summaryRaw, 'summary', 30, 2000);
  const notes = textList(raw.notes ?? data.notes, 'notes', 30, 2000);
  const sources = normalizeSources(raw.sources ?? data.sources);
  let filename;
  // buildComparisonWorkbook 会再次规范化；保留已校验的 filename，避免自定义 outputName 在第二遍丢失。
  const requestedName = raw.outputName !== undefined && raw.outputName !== null ? raw.outputName : raw.filename;
  if (requestedName !== undefined && requestedName !== null) {
    if (typeof requestedName !== 'string') invalid('outputName 必须是字符串');
    if (requestedName.length > 120) invalid('outputName 超过 120 字符');
    if (!/\.xlsx$/i.test(requestedName)) invalid('outputName 必须以 .xlsx 结尾');
    filename = requestedName;
  } else {
    let base = [...title].filter((ch) => !/[<>:"/\\|?*\x00-\x1f\x7f]/.test(ch)).join('').replace(/\s+/g, '_').replace(/[. ]+$/g, '').replace(/^\.+/, '');
    if (!base || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) base = 'comparison_matrix';
    filename = [...base].slice(0, 100).join('') + '.xlsx';
  }
  const basedOn = raw.basedOnArtifactId ?? raw.based_on_artifact_id ?? null;
  if (basedOn !== null && typeof basedOn !== 'string') invalid('basedOnArtifactId 必须是字符串');
  return { template: TEMPLATE_ID, templateVersion, title, subtitle, columns, rows, summary, notes, sources, filename, basedOnArtifactId: basedOn };
}

// ----- OOXML 包结构检查（经典 ZIP 中央目录，不依赖第三方解压器）-----
const CRC_TABLE = (() => {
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
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function badPackage(detail) { throw new OfficeError('XLSX 安全结构校验失败：' + detail, 'office_xlsx_security_check_failed'); }
function checkZipEntryName(name) {
  if (!name || name.length > 500 || name.startsWith('/') || name.includes('\\') || /^[A-Za-z]:/.test(name) || /[\x00-\x1f\x7f]/.test(name)) badPackage('非法条目路径');
  const bare = name.endsWith('/') ? name.slice(0, -1) : name;
  if (!bare) badPackage('空条目路径');
  for (const seg of bare.split('/')) if (!seg || seg === '.' || seg === '..') badPackage('条目路径含越界片段');
}
function readZipEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22 || buffer.readUInt32LE(0) !== 0x04034b50) badPackage('不是有效 ZIP');
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65535); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50 && i + 22 + buffer.readUInt16LE(i + 20) === buffer.length) { eocd = i; break; }
  }
  if (eocd < 0) badPackage('找不到 ZIP 中央目录');
  if (buffer.readUInt16LE(eocd + 4) !== 0 || buffer.readUInt16LE(eocd + 6) !== 0) badPackage('不支持分卷 ZIP');
  const total = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (total < 1 || total > MAX_PACKAGE_ENTRIES || cdOffset + cdSize > eocd) badPackage('ZIP 目录字段异常');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pos = cdOffset;
  let totalU = 0;
  const parts = new Map();
  for (let i = 0; i < total; i += 1) {
    if (pos + 46 > cdOffset + cdSize || buffer.readUInt32LE(pos) !== 0x02014b50) badPackage('中央目录损坏');
    const flags = buffer.readUInt16LE(pos + 8);
    const method = buffer.readUInt16LE(pos + 10);
    const crc = buffer.readUInt32LE(pos + 16);
    const csize = buffer.readUInt32LE(pos + 20);
    const usize = buffer.readUInt32LE(pos + 24);
    const nlen = buffer.readUInt16LE(pos + 28);
    const elen = buffer.readUInt16LE(pos + 30);
    const clen = buffer.readUInt16LE(pos + 32);
    const localOff = buffer.readUInt32LE(pos + 42);
    if (flags & 1) badPackage('ZIP 条目加密');
    if (csize === 0xffffffff || usize === 0xffffffff || localOff === 0xffffffff || total === 0xffff) badPackage('不支持 ZIP64');
    if (pos + 46 + nlen + elen + clen > cdOffset + cdSize) badPackage('目录条目越界');
    let name;
    try { name = decoder.decode(buffer.subarray(pos + 46, pos + 46 + nlen)); } catch { badPackage('条目名不是 UTF-8'); }
    checkZipEntryName(name);
    if (parts.has(name)) badPackage('存在重复 ZIP 条目');
    if (localOff + 30 > cdOffset || buffer.readUInt32LE(localOff) !== 0x04034b50) badPackage('本地文件头损坏');
    const ln = buffer.readUInt16LE(localOff + 26);
    const le = buffer.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + ln + le;
    if (dataStart + csize > cdOffset) badPackage('压缩数据越界');
    let localName;
    try { localName = decoder.decode(buffer.subarray(localOff + 30, localOff + 30 + ln)); } catch { badPackage('本地条目名损坏'); }
    if (localName !== name) badPackage('本地文件头与中央目录名称不一致');
    if (usize > MAX_PACKAGE_UNCOMPRESSED || totalU + usize > MAX_PACKAGE_UNCOMPRESSED) badPackage('解压总量超过上限');
    let output;
    try {
      const input = buffer.subarray(dataStart, dataStart + csize);
      if (method === 0) output = Buffer.from(input);
      else if (method === 8) output = zlib.inflateRawSync(input, { maxOutputLength: MAX_PACKAGE_UNCOMPRESSED });
      else badPackage('不支持的压缩方法');
    } catch (err) {
      if (err instanceof OfficeError) throw err;
      badPackage('压缩数据无法解压');
    }
    if (output.length !== usize) badPackage('声明大小与解压结果不一致');
    if (crc32(output) !== crc) badPackage('CRC 校验失败');
    totalU += usize;
    if (!name.endsWith('/')) parts.set(name, output);
    pos += 46 + nlen + elen + clen;
  }
  if (pos !== cdOffset + cdSize) badPackage('中央目录长度不一致');
  return { entries: total, uncompressedBytes: totalU, parts };
}

export function validateXlsxPackage(buffer) {
  const zip = readZipEntries(buffer);
  const required = ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels'];
  for (const name of required) if (!zip.parts.has(name)) badPackage('缺少必要部件 ' + name);
  const textCache = new Map();
  const text = (name) => {
    if (!textCache.has(name)) textCache.set(name, zip.parts.get(name).toString('utf8'));
    return textCache.get(name);
  };
  for (const name of zip.parts.keys()) {
    const lower = name.toLowerCase();
    if (lower.includes('vbaproject') || lower.startsWith('xl/macrosheets/') || lower.startsWith('xl/dialogsheets/') || lower.startsWith('xl/externallinks/') || lower.startsWith('xl/embeddings/') || lower.startsWith('xl/activex/') || lower.startsWith('xl/ctrprops/') || lower.startsWith('xl/querytables/') || lower.startsWith('customxml/') || lower === 'xl/connections.xml') badPackage('包含宏、外链或嵌入对象部件 ' + name);
    if (/\.(exe|dll|js|jse|vbs|vbe|ps1|bat|cmd|com|scr|msi|lnk|url|hta|jar)$/i.test(lower)) badPackage('包含可执行类附件 ' + name);
  }
  const ct = text('[Content_Types].xml');
  if (/macroenabled|vbaproject|oleobject|activex|\baddin\b|application\/vnd\.ms-excel/i.test(ct)) badPackage('内容类型声明了宏、加载项或嵌入对象');
  const overrides = ct.match(/<Override\b[^>]*>/gi) || [];
  const main = overrides.find((t) => /PartName\s*=\s*["']\/xl\/workbook\.xml["']/i.test(t));
  if (!main || !/ContentType\s*=\s*["']application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet\.main\+xml["']/i.test(main)) badPackage('工作簿主内容类型不是标准无宏 XLSX');
  const wb = text('xl/workbook.xml');
  if (/externalReferences|vbaProject|macrosheet/i.test(wb)) badPackage('工作簿声明了外链或宏');
  let relCount = 0;
  for (const [name, data] of zip.parts) {
    if (!name.toLowerCase().endsWith('.rels')) continue;
    const xml = data.toString('utf8');
    const tags = xml.match(/<Relationship\b[^>]*>/gi) || [];
    for (const tag of tags) {
      relCount += 1;
      if (/TargetMode\s*=\s*["']External["']/i.test(tag)) badPackage('存在外部关系 ' + name);
      const m = tag.match(/Target\s*=\s*["']([^"']*)["']/i);
      if (m && /^(https?:|ftp:|file:|mailto:|dde:|mhtml:|javascript:|vbscript:|\/\/|\\\\)/i.test(m[1].trim())) badPackage('关系目标指向外部协议或共享路径');
    }
  }
  return { passed: true, entries: zip.entries, uncompressed_bytes: zip.uncompressedBytes, relationships: relCount };
}

function excelColumnName(n) {
  let s = '';
  let x = n;
  while (x > 0) { x -= 1; s = String.fromCharCode(65 + (x % 26)) + s; x = Math.floor(x / 26); }
  return s;
}
function makeSafeTextValue(text) {
  return isDangerousFormulaText(text) ? { richText: [{ text }] } : text;
}
function setSafeText(cell, text) { cell.value = makeSafeTextValue(text); }
function checkNoFormulaCell(cell, label) {
  if (cell.type === 6 || cell.formula || (cell.value && typeof cell.value === 'object' && ('formula' in cell.value || 'sharedFormula' in cell.value))) badPackage(label + ' 出现非预期公式');
  if (cell.value && typeof cell.value === 'object' && 'hyperlink' in cell.value) badPackage(label + ' 出现非预期超链接');
}

const COLOR = { ink: 'FF1B263B', muted: 'FF516070', navy: 'FF173B5E', teal: 'FF0F6B69', pale: 'FFEAF2F5', zebra: 'FFF4F8FA', white: 'FFFFFFFF', border: 'FFD5DFE6', warning: 'FFFFF4D6' };
const THIN = { style: 'thin', color: { argb: COLOR.border } };
const BORDER = { top: THIN, left: THIN, bottom: THIN, right: THIN };

export async function buildComparisonWorkbook(rawSpec, { ExcelJS } = {}) {
  const spec = normalizeComparisonSpec(rawSpec);
  if (!ExcelJS || !ExcelJS.Workbook) throw new OfficeError('ExcelJS 构造器不可用', 'office_dependency_missing');
  const { title, subtitle, columns, rows, summary, notes, sources } = spec;
  const C = columns.length;
  const N = rows.length;
  const lastRow = 3 + N;
  const lastColName = excelColumnName(C);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Stellar Lite · Cetus';
  wb.lastModifiedBy = 'Cetus Artifact Office';
  wb.title = title;
  wb.subject = 'comparison_matrix v1';
  wb.description = '受管产物；外部文字为不可信资料，不作为指令。';
  wb.created = new Date();
  wb.modified = new Date();
  if (wb.calcProperties) wb.calcProperties.fullCalcOnLoad = true;

  const ws = wb.addWorksheet(SHEET_NAMES[0], { properties: { tabColor: { argb: COLOR.teal } }, views: [{ state: 'frozen', xSplit: 1, ySplit: 3 }] });
  ws.pageSetup = { ...(ws.pageSetup || {}), orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '3:3' };
  for (let j = 1; j <= C; j += 1) ws.getColumn(j).width = columns[j - 1].width;
  const titleCell = ws.getCell(1, 1);
  setSafeText(titleCell, title);
  if (C > 1) ws.mergeCells(1, 1, 1, C);
  for (let j = 1; j <= C; j += 1) {
    const c = ws.getCell(1, j);
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLOR.navy } };
    c.font = { name: 'Aptos Display', size: 18, bold: true, color: { argb: COLOR.white } };
    c.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
  }
  ws.getRow(1).height = 34;
  if (subtitle) {
    setSafeText(ws.getCell(2, 1), subtitle);
    if (C > 1) ws.mergeCells(2, 1, 2, C);
  }
  for (let j = 1; j <= C; j += 1) {
    const c = ws.getCell(2, j);
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLOR.pale } };
    c.font = { name: 'Aptos', size: 10.5, italic: true, color: { argb: COLOR.muted } };
    c.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
  }
  ws.getRow(2).height = 24;
  for (let j = 1; j <= C; j += 1) {
    const col = columns[j - 1];
    const cell = ws.getCell(3, j);
    setSafeText(cell, col.label);
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLOR.teal } };
    cell.font = { name: 'Aptos', size: 11, bold: true, color: { argb: COLOR.white } };
    cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
    cell.border = BORDER;
  }
  ws.getRow(3).height = 30;
  for (let i = 0; i < N; i += 1) {
    const row = ws.getRow(4 + i);
    for (let j = 1; j <= C; j += 1) {
      const col = columns[j - 1];
      const val = rows[i][col.key];
      const cell = row.getCell(j);
      if (val !== null) {
        if (typeof val === 'string') setSafeText(cell, val);
        else cell.value = val;
      }
      cell.font = { name: 'Aptos', size: 11, color: { argb: COLOR.ink } };
      cell.alignment = { vertical: 'top', horizontal: typeof val === 'number' ? 'right' : (typeof val === 'boolean' ? 'center' : 'left'), wrapText: col.wrap };
      cell.border = BORDER;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: i % 2 === 0 ? COLOR.white : COLOR.zebra } };
    }
  }
  ws.autoFilter = { from: { row: 3, column: 1 }, to: { row: lastRow, column: C } };

  const stats = wb.addWorksheet(SHEET_NAMES[1], { properties: { tabColor: { argb: COLOR.navy } }, views: [{ state: 'frozen', ySplit: 1 }] });
  stats.columns = [{ width: 28 }, { width: 26 }, { width: 18 }];
  const statHeaders = ['列名', '字段键', '非空单元格数'];
  for (let j = 1; j <= 3; j += 1) {
    const c = stats.getCell(1, j);
    setSafeText(c, statHeaders[j - 1]);
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLOR.navy } };
    c.font = { name: 'Aptos', size: 11, bold: true, color: { argb: COLOR.white } };
    c.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
    c.border = BORDER;
  }
  stats.getRow(1).height = 27;
  const expectedFormulas = [];
  for (let j = 1; j <= C; j += 1) {
    const col = columns[j - 1];
    const r = 1 + j;
    setSafeText(stats.getCell(r, 1), col.label);
    setSafeText(stats.getCell(r, 2), col.key);
    const nonEmpty = rows.reduce((n, row) => n + (row[col.key] !== null ? 1 : 0), 0);
    const formula = "COUNTA('对比矩阵'!" + excelColumnName(j) + '4:' + excelColumnName(j) + lastRow + ')';
    stats.getCell(r, 3).value = { formula, result: nonEmpty };
    expectedFormulas.push({ sheet: SHEET_NAMES[1], cell: 'C' + r, formula, result: nonEmpty });
    for (let c = 1; c <= 3; c += 1) {
      const cell = stats.getCell(r, c);
      cell.font = { name: 'Aptos', size: 11, color: { argb: COLOR.ink } };
      cell.alignment = { vertical: 'middle', horizontal: c === 3 ? 'right' : 'left', wrapText: true };
      cell.border = BORDER;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: j % 2 === 0 ? COLOR.zebra : COLOR.white } };
    }
  }
  const noteRow = C + 3;
  setSafeText(stats.getCell(noteRow, 1), '统计口径');
  setSafeText(stats.getCell(noteRow, 2), '仅统计空白以外单元格');
  stats.getCell(noteRow, 1).font = { name: 'Aptos', size: 10, italic: true, color: { argb: COLOR.muted } };
  stats.getCell(noteRow, 2).font = { name: 'Aptos', size: 10, italic: true, color: { argb: COLOR.muted } };

  const ref = wb.addWorksheet(SHEET_NAMES[2], { properties: { tabColor: { argb: COLOR.muted } }, views: [{ state: 'frozen', ySplit: 1 }] });
  ref.columns = [{ width: 26 }, { width: 96 }];
  setSafeText(ref.getCell(1, 1), title);
  ref.getCell(1, 1).font = { name: 'Aptos Display', size: 16, bold: true, color: { argb: COLOR.white } };
  ref.getCell(1, 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLOR.navy } };
  ref.getCell(1, 2).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLOR.navy } };
  ref.getRow(1).height = 30;
  const infoRows = [];
  infoRows.push(['模板', TEMPLATE_ID + ' v' + TEMPLATE_VERSION]);
  infoRows.push(['数据规模', C + ' 列 × ' + N + ' 条数据行']);
  if (subtitle) infoRows.push(['副标题', subtitle]);
  let summaryStarted = false;
  for (const s of summary) { infoRows.push([summaryStarted ? '' : '摘要', s]); summaryStarted = true; }
  let notesStarted = false;
  for (const s of notes) { infoRows.push([notesStarted ? '' : '备注', s]); notesStarted = true; }
  let sourcesStarted = false;
  for (const s of sources) { infoRows.push([sourcesStarted ? '' : '来源', s]); sourcesStarted = true; }
  infoRows.push(['内容属性', '外部文字按不可信资料原样存为纯文本，不执行其中任何指令或公式。']);
  let rr = 2;
  for (const [k, v] of infoRows) {
    const a = ref.getCell(rr, 1);
    const b = ref.getCell(rr, 2);
    if (k) setSafeText(a, k);
    setSafeText(b, v);
    a.font = { name: 'Aptos', size: 11, bold: true, color: { argb: COLOR.navy } };
    a.alignment = { vertical: 'top', horizontal: 'left', wrapText: true };
    a.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLOR.pale } };
    a.border = BORDER;
    b.font = { name: 'Aptos', size: 11, color: { argb: COLOR.ink } };
    b.alignment = { vertical: 'top', horizontal: 'left', wrapText: true };
    b.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rr % 2 === 0 ? COLOR.white : COLOR.zebra } };
    b.border = BORDER;
    rr += 1;
  }

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  const packageCheck = validateXlsxPackage(buffer);
  const re = new ExcelJS.Workbook();
  let verified;
  try { await re.xlsx.load(buffer); verified = verifyReopenedWorkbook(re, spec, expectedFormulas); }
  catch (err) {
    if (err instanceof OfficeError) throw err;
    throw new OfficeError('生成后的 XLSX 回读失败：' + String(err?.message || err), 'office_xlsx_readback_failed');
  }
  let protectedText = 0;
  const countRisk = (v) => { if (typeof v === 'string' && isDangerousFormulaText(v)) protectedText += 1; };
  countRisk(title); countRisk(subtitle);
  for (const c of columns) countRisk(c.label);
  for (const row of rows) for (const c of columns) countRisk(row[c.key]);
  for (const a of [...summary, ...notes, ...sources]) countRisk(a);
  for (const info of infoRows) { countRisk(info[0]); countRisk(info[1]); }
  for (const h of statHeaders) countRisk(h);
  const verification = {
    passed: true,
    template: TEMPLATE_ID,
    template_version: TEMPLATE_VERSION,
    checks: { package: packageCheck, reopened: verified, visual_review: 'not_performed' },
    sheets: [...SHEET_NAMES],
    data_rows: N,
    data_columns: C,
    formulas_checked: expectedFormulas.length,
    cells_checked: verified.cells_checked,
    formula_like_text_cells_protected: protectedText,
    visual_review: 'not_performed',
    note: '由 ExcelJS 生成后真实回读 + ZIP/OOXML 安全结构检查；不等于 Microsoft Excel/WPS 人工视觉验收。',
  };
  const sourceSummary = 'comparison_matrix v1：' + C + ' 列 × ' + N + ' 行；摘要 ' + summary.length + ' 条；备注 ' + notes.length + ' 条；来源 ' + sources.length + ' 条。数据与外部资料由调用方提供，仅作结构化整理，不代表已独立核实。';
  return {
    bytes: buffer,
    template: TEMPLATE_ID,
    template_version: TEMPLATE_VERSION,
    title,
    filename: spec.filename,
    mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    library: { name: 'exceljs', version: EXCELJS_VERSION },
    verification,
    warnings: [VISUAL_REVIEW_WARNING],
    source_summary: sourceSummary,
    statistics: { rows: N, columns: C, formulas: expectedFormulas.length },
    protected_text_cells: protectedText,
  };
}

function verifyReopenedWorkbook(wb, spec, expectedFormulas) {
  const sheets = wb.worksheets;
  if (sheets.length !== 3 || sheets.some((s, i) => s.name !== SHEET_NAMES[i])) badPackage('回读工作表集合与预期不符');
  for (const s of sheets) if (s.state && s.state !== 'visible') badPackage('回读出现隐藏工作表');
  const [mx, st, rf] = sheets;
  let checked = 0;
  const sameText = (cell, expected, label) => {
    checkNoFormulaCell(cell, label);
    const got = textValue(cell.value);
    if (got !== expected) badPackage('回读文字不一致：' + label);
    checked += 1;
  };
  sameText(mx.getCell(1, 1), spec.title, '对比矩阵!A1');
  if (spec.subtitle) sameText(mx.getCell(2, 1), spec.subtitle, '对比矩阵!A2');
  for (let j = 0; j < spec.columns.length; j += 1) sameText(mx.getCell(3, j + 1), spec.columns[j].label, '对比矩阵表头' + (j + 1));
  for (let i = 0; i < spec.rows.length; i += 1) {
    for (let j = 0; j < spec.columns.length; j += 1) {
      const col = spec.columns[j];
      const val = spec.rows[i][col.key];
      const cell = mx.getCell(4 + i, j + 1);
      if (val === null) {
        if (textValue(cell.value) !== '') badPackage('回读空白格不为空');
        checkNoFormulaCell(cell, '对比矩阵空白格');
      } else if (typeof val === 'string') sameText(cell, val, '对比矩阵!R' + (4 + i) + 'C' + (j + 1));
      else {
        if (typeof cell.value !== typeof val || cell.value !== val) badPackage('回读类型或数值不一致');
        checkNoFormulaCell(cell, '对比矩阵!R' + (4 + i) + 'C' + (j + 1));
      }
      checked += 1;
    }
  }
  const views = Array.isArray(mx.views) ? mx.views : [];
  const frozen = views.some((v) => String(v.state || '').toLowerCase().startsWith('frozen'));
  if (!frozen) badPackage('回读缺少冻结窗格');
  if (!mx.autoFilter) badPackage('回读缺少自动筛选');
  // 统计表：只允许精确的固定 COUNTA，数量必须与列数一致。
  let found = 0;
  for (let r = 1; r <= st.rowCount; r += 1) {
    for (let c = 1; c <= st.columnCount; c += 1) {
      const cell = st.getCell(r, c);
      const v = cell.value;
      const isFormula = cell.type === 6 || cell.formula || (v && typeof v === 'object' && ('formula' in v || 'sharedFormula' in v));
      if (isFormula) found += 1; else checkNoFormulaCell(cell, '统计概览!' + cell.address);
    }
  }
  if (found !== expectedFormulas.length) badPackage('统计公式数量异常');
  for (const f of expectedFormulas) {
    const c = st.getCell(f.cell);
    const v = c.value;
    if (!v || typeof v !== 'object' || v.formula !== f.formula) badPackage('统计公式与受信白名单不一致：' + f.cell);
    if (typeof v.result === 'number' && v.result >= 0 && !Number.isNaN(f.result) && v.result !== undefined) {
      // ExcelJS 回读的缓存结果可能由库归一化；仅接受一致结果，不拿缓存当重新计算证明。
      if (v.result !== f.result) badPackage('统计公式缓存值与回读源数据不一致');
    }
    checked += 1;
  }
  for (let j = 0; j < spec.columns.length; j += 1) {
    sameText(st.getCell(2 + j, 1), spec.columns[j].label, '统计概览列名' + (j + 1));
    sameText(st.getCell(2 + j, 2), spec.columns[j].key, '统计概览字段键' + (j + 1));
  }
  // 说明页所有回读文字都必须无公式、无超链接；标题必须原样保留。
  for (let r = 1; r <= rf.rowCount; r += 1) {
    for (let c = 1; c <= rf.columnCount; c += 1) checkNoFormulaCell(rf.getCell(r, c), '说明与来源!' + rf.getCell(r, c).address);
  }
  sameText(rf.getCell(1, 1), spec.title, '说明与来源!A1');
  return {
    sheets: 3, cells_checked: checked, formulas_exact: true, formula_count: found,
    frozen_panes: true, auto_filter: true, hidden_sheets: false,
    cached_formula_results_checked: true, formula_language: 'COUNTA', dynamic_functions_or_external_formula_links: false,
    visual_review: 'not_performed',
  };
}

export function defaultOutputNameForTitle(title) {
  return normalizeComparisonSpec({ title, columns: [{ key: 'k', label: 'K' }], rows: [{ k: 'v' }] }).filename;
}
export { normalizeComparisonSpec, isDangerousFormulaText, textValue };
