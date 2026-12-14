import zlib from 'node:zlib';
import path from 'node:path';
import { OfficeError, validateXlsxPackage } from './excel-comparison.js';

// M2：对 Word / PowerPoint 做独立的 OOXML 包校验（不信任上游库一定会写安全包）。
const MAX_ENTRIES = 2048;
const MAX_UNCOMPRESSED = 64 * 1024 * 1024;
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
function labelOf(kind) { return kind === 'docx' ? 'DOCX' : kind === 'pptx' ? 'PPTX' : String(kind).toUpperCase(); }
function badPackage(kind, detail) {
  throw new OfficeError(labelOf(kind) + ' 安全结构校验失败：' + detail, 'office_' + kind + '_security_check_failed');
}
function checkEntryName(kind, name) {
  if (!name || name.length > 500 || name.startsWith('/') || name.includes('\\') || /^[A-Za-z]:/.test(name) || /[\x00-\x1f\x7f]/.test(name)) badPackage(kind, '非法条目路径');
  const bare = name.endsWith('/') ? name.slice(0, -1) : name;
  if (!bare) badPackage(kind, '空条目路径');
  for (const seg of bare.split('/')) if (!seg || seg === '.' || seg === '..') badPackage(kind, '条目路径含越界片段');
}
export function readOfficeZip(kind, buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22 || buffer.readUInt32LE(0) !== 0x04034b50) badPackage(kind, '不是有效 ZIP');
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65535); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50 && i + 22 + buffer.readUInt16LE(i + 20) === buffer.length) { eocd = i; break; }
  }
  if (eocd < 0) badPackage(kind, '找不到 ZIP 中央目录');
  if (buffer.readUInt16LE(eocd + 4) !== 0 || buffer.readUInt16LE(eocd + 6) !== 0) badPackage(kind, '不支持分卷 ZIP');
  const total = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (total < 1 || total > MAX_ENTRIES || cdOffset + cdSize > eocd) badPackage(kind, 'ZIP 目录字段异常');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pos = cdOffset;
  let totalU = 0;
  const parts = new Map();
  for (let i = 0; i < total; i += 1) {
    if (pos + 46 > cdOffset + cdSize || buffer.readUInt32LE(pos) !== 0x02014b50) badPackage(kind, '中央目录损坏');
    const flags = buffer.readUInt16LE(pos + 8);
    const method = buffer.readUInt16LE(pos + 10);
    const crc = buffer.readUInt32LE(pos + 16);
    const csize = buffer.readUInt32LE(pos + 20);
    const usize = buffer.readUInt32LE(pos + 24);
    const nlen = buffer.readUInt16LE(pos + 28);
    const elen = buffer.readUInt16LE(pos + 30);
    const clen = buffer.readUInt16LE(pos + 32);
    const localOff = buffer.readUInt32LE(pos + 42);
    if (flags & 1) badPackage(kind, 'ZIP 条目加密');
    if (csize === 0xffffffff || usize === 0xffffffff || localOff === 0xffffffff || total === 0xffff) badPackage(kind, '不支持 ZIP64');
    if (pos + 46 + nlen + elen + clen > cdOffset + cdSize) badPackage(kind, '目录条目越界');
    let name;
    try { name = decoder.decode(buffer.subarray(pos + 46, pos + 46 + nlen)); } catch { badPackage(kind, '条目名不是 UTF-8'); }
    checkEntryName(kind, name);
    if (parts.has(name)) badPackage(kind, '存在重复 ZIP 条目');
    if (localOff + 30 > cdOffset || buffer.readUInt32LE(localOff) !== 0x04034b50) badPackage(kind, '本地文件头损坏');
    const ln = buffer.readUInt16LE(localOff + 26);
    const le = buffer.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + ln + le;
    if (dataStart + csize > cdOffset) badPackage(kind, '压缩数据越界');
    let localName;
    try { localName = decoder.decode(buffer.subarray(localOff + 30, localOff + 30 + ln)); } catch { badPackage(kind, '本地条目名损坏'); }
    if (localName !== name) badPackage(kind, '本地文件头与中央目录名称不一致');
    if (usize > MAX_UNCOMPRESSED || totalU + usize > MAX_UNCOMPRESSED) badPackage(kind, '解压总量超过上限');
    let output;
    try {
      const input = buffer.subarray(dataStart, dataStart + csize);
      if (method === 0) output = Buffer.from(input);
      else if (method === 8) output = zlib.inflateRawSync(input, { maxOutputLength: MAX_UNCOMPRESSED });
      else badPackage(kind, '不支持的压缩方法');
    } catch (err) {
      if (err instanceof OfficeError) throw err;
      badPackage(kind, '压缩数据无法解压');
    }
    if (output.length !== usize) badPackage(kind, '声明大小与解压结果不一致');
    if (crc32(output) !== crc) badPackage(kind, 'CRC 校验失败');
    totalU += usize;
    if (!name.endsWith('/')) parts.set(name, output);
    pos += 46 + nlen + elen + clen;
  }
  if (pos !== cdOffset + cdSize) badPackage(kind, '中央目录长度不一致');
  return { entries: total, uncompressedBytes: totalU, parts };
}
function relBase(relsName) {
  if (relsName === '_rels/.rels') return '';
  const m = relsName.match(/^(.*?)\/_rels\/[^/]+\.rels$/);
  return m ? m[1] : path.posix.dirname(path.posix.dirname(relsName));
}
function decodeXmlText(s) {
  return s.replace(/&(amp|lt|gt|quot|apos|#x[0-9a-f]+|#[0-9]+);/gi, (m, n) => {
    if (n === 'amp') return '&'; if (n === 'lt') return '<'; if (n === 'gt') return '>'; if (n === 'quot') return '"'; if (n === 'apos') return "'";
    const code = n[1].toLowerCase() === 'x' ? parseInt(n.slice(2), 16) : parseInt(n.slice(1), 10);
    try { return Number.isFinite(code) ? String.fromCodePoint(code) : m; } catch { return m; }
  });
}
function relationshipTargets(zip, zipName) {
  const xml = zip.parts.get(zipName).toString('utf8');
  return [...xml.matchAll(/<Relationship\b[^>]*>/gi)].map((m) => {
    const tag = m[0];
    const attr = (n) => { const a = tag.match(new RegExp('\\b' + n + '\\s*=\\s*["\']([^"\']*)["\']', 'i')); return a ? a[1] : ''; };
    return { tag, type: attr('Type'), target: attr('Target'), targetMode: attr('TargetMode') };
  });
}
export function inspectOfficePackage(kind, buffer) {
  if (kind !== 'docx' && kind !== 'pptx') throw new OfficeError('不支持的 Office 包类型', 'office_template_unsupported');
  const zip = readOfficeZip(kind, buffer);
  const required = kind === 'docx'
    ? ['[Content_Types].xml', '_rels/.rels', 'word/document.xml']
    : ['[Content_Types].xml', '_rels/.rels', 'ppt/presentation.xml', 'ppt/_rels/presentation.xml.rels', 'ppt/slides/slide1.xml'];
  for (const name of required) if (!zip.parts.has(name)) badPackage(kind, '缺少必要部件 ' + name);
  const textCache = new Map();
  const text = (name) => { if (!textCache.has(name)) textCache.set(name, zip.parts.get(name).toString('utf8')); return textCache.get(name); };
  // 允许的关系：普通包关系 + PPT 原生图表的数据工作簿（仅固定路径、且工作簿自身必须通过 XLSX 无宏校验）。
  const allowedChartWorkbooks = new Set();
  const relEntries = [...zip.parts.keys()].filter((n) => n.toLowerCase().endsWith('.rels'));
  for (const relName of relEntries) {
    const base = relBase(relName);
    for (const rel of relationshipTargets(zip, relName)) {
      if (!rel.type) badPackage(kind, '关系缺少 Type：' + relName);
      if (/TargetMode\s*=\s*["']External["']/i.test(rel.tag) || rel.targetMode) badPackage(kind, '存在外部关系 ' + relName);
      if (!rel.target) badPackage(kind, '关系缺少 Target：' + relName);
      if (/^(https?:|ftp:|file:|mailto:|dde:|mhtml:|javascript:|vbscript:|\/\/|\\\\)/i.test(rel.target.trim())) badPackage(kind, '关系目标指向外部协议或共享路径');
      if (/\/(oleObject|control|activeX|externalLink|attachedTemplate|video|audio|hyperlink|vmlDrawing)(["'/]|$)/i.test(rel.type)) badPackage(kind, '存在不允许的关系类型 ' + rel.type);
      const rawTarget = decodeXmlText(rel.target.trim());
      const hashAt = rawTarget.indexOf('#');
      const targetOnly = hashAt >= 0 ? rawTarget.slice(0, hashAt) : rawTarget;
      const resolved = (targetOnly.startsWith('/') ? path.posix.normalize(targetOnly.slice(1)) : path.posix.normalize(base ? base + '/' + targetOnly : targetOnly));
      if (resolved.startsWith('../') || resolved === '..' || resolved.startsWith('/') || resolved.includes('\\')) badPackage(kind, '关系目标越界');
      // 只匹配真正的 OOXML package 关系；包元数据 URI 中也含 /package/，不能混淆。
      const isPackageRelationship = /\/relationships\/package$/i.test(rel.type);
      if (kind === 'docx' && isPackageRelationship) badPackage(kind, 'Word 包不允许嵌入对象');
      if (kind === 'pptx' && isPackageRelationship) {
        if (!/^ppt\/charts\/_rels\/chart\d+\.xml\.rels$/.test(relName) || !/^ppt\/embeddings\/Microsoft_Excel_Worksheet\d+\.xlsx$/.test(resolved)) badPackage(kind, 'PPT 包存在非图表数据嵌入对象');
        allowedChartWorkbooks.add(resolved);
      }
      if (targetOnly && !zip.parts.has(resolved)) badPackage(kind, '关系指向不存在的部件 ' + resolved);
    }
  }
  for (const [name, data] of zip.parts) {
    const lower = name.toLowerCase();
    const allowedPrefix = kind === 'docx'
      ? (lower === '[content_types].xml' || lower.startsWith('_rels/') || lower.startsWith('docprops/') || lower.startsWith('word/'))
      : (lower === '[content_types].xml' || lower.startsWith('_rels/') || lower.startsWith('docprops/') || lower.startsWith('ppt/'));
    if (!allowedPrefix) badPackage(kind, '包含格式范围之外的部件 ' + name);
    if (/\.(exe|dll|js|jse|vbs|vbe|ps1|bat|cmd|com|scr|msi|lnk|url|hta|jar|docm|dotm|xlsm|xltm|pptm|potm|ppsm)$/i.test(lower)) badPackage(kind, '包含可执行或启用宏的附件 ' + name);
    if (lower.startsWith('customxml/') || lower.includes('vbaproject') || lower.includes('activex') || lower.includes('oleobject') || lower.includes('externallinks') || lower.includes('macrosheet') || lower.includes('dialogsheet') || lower.includes('ctrlprops') || lower.includes('querytable') || lower.includes('webextension') || lower.includes('attachedtemplate')) badPackage(kind, '包含宏、外链或嵌入对象部件 ' + name);
    if (lower.startsWith('ppt/embeddings/')) {
      if (kind !== 'pptx' || !allowedChartWorkbooks.has(name)) badPackage(kind, '包含未授权的嵌入对象 ' + name);
      try { validateXlsxPackage(data); } catch { badPackage(kind, '图表数据工作簿未通过无宏 XLSX 校验 ' + name); }
    } else if (lower.includes('embedding')) badPackage(kind, '包含嵌入对象部件 ' + name);
    if (lower.endsWith('.xml') || lower.endsWith('.rels')) {
      const xml = text(name);
      if (/<!DOCTYPE|<!ENTITY/i.test(xml)) badPackage(kind, 'XML 包含不允许的 DTD 或实体声明 ' + name);
      if (/<o:OLEObject\b|<w:altChunk\b|\bvbaProject\b|\bmacroEnabled\b/i.test(xml)) badPackage(kind, 'XML 声明了宏或嵌入对象 ' + name);
    }
  }
  const ct = text('[Content_Types].xml');
  if (/macroenabled|vbaproject|oleobject|activex|\baddin\b|application\/vnd\.ms-excel|application\/vnd\.ms-word|application\/vnd\.ms-powerpoint|application\/vnd\.ms-office/i.test(ct)) badPackage(kind, '内容类型声明了宏、加载项或嵌入对象');
  const overrides = ct.match(/<Override\b[^>]*>/gi) || [];
  const mainPath = kind === 'docx' ? '/word/document.xml' : '/ppt/presentation.xml';
  const mainType = kind === 'docx'
    ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'
    : 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml';
  const main = overrides.find((t) => t.includes('PartName="' + mainPath + '"') || t.includes("PartName='" + mainPath + "'"));
  if (!main || !main.toLowerCase().includes('contenttype="' + mainType.toLowerCase() + '"') && !main.toLowerCase().includes("contenttype='" + mainType.toLowerCase() + "'")) badPackage(kind, '主内容类型不是标准无宏 Office Open XML');
  if (kind === 'docx') {
    if (/altChunk|vbaProject|macrosheet|externalReference|attachedTemplate/i.test(text('word/document.xml'))) badPackage(kind, '文档声明了外链或嵌入对象');
  } else {
    if (/vbaProject|macrosheet|externalReference|oleObject/i.test(text('ppt/presentation.xml'))) badPackage(kind, '演示文稿声明了外链或宏');
    const slideNames = [...zip.parts.keys()].filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n));
    if (!slideNames.length) badPackage(kind, '演示文稿没有幻灯片');
  }
  return {
    zip,
    validation: { passed: true, entries: zip.entries, uncompressed_bytes: zip.uncompressedBytes, relationships: relEntries.reduce((n, r) => n + relationshipTargets(zip, r).length, 0), chart_data_workbooks: allowedChartWorkbooks.size }
  };
}
export function validateDocxPackage(buffer) { return inspectOfficePackage('docx', buffer).validation; }
export function validatePptxPackage(buffer) { return inspectOfficePackage('pptx', buffer).validation; }
