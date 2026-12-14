import { OfficeError } from './excel-comparison.js';
import { validateArtifactFilename } from '../../core/artifacts/store.js';

// M2 共享的规格校验。只接受结构化文字/有限数字/内联位图，不读取路径或网络资源。
export { OfficeError };
export const MAX_IMAGE_BYTES = 1536 * 1024;
export const MAX_IMAGE_SIDE = 4096;
export const MAX_IMAGE_PIXELS = 8000000;
const MISSING_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const BIDI_CONTROL = /[\u202a-\u202e\u2066-\u2069]/;

export function invalidSpec(message, code = 'office_invalid_spec') { throw new OfficeError(message, code); }
export function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}
export function cleanString(value, label, { max = 4000, required = false, oneLine = false } = {}) {
  if (value === undefined || value === null) {
    if (required) invalidSpec(label + ' 不能为空');
    return '';
  }
  if (typeof value !== 'string') invalidSpec(label + ' 必须是字符串');
  if (typeof value.isWellFormed === 'function' && !value.isWellFormed()) invalidSpec(label + ' 不是有效的 Unicode 文本');
  if (MISSING_CONTROL.test(value)) invalidSpec(label + ' 包含不允许的控制字符');
  let s = value.replace(/\r\n?/g, '\n');
  if (oneLine) s = s.replace(/[\n\t]+/g, ' ').replace(/[ \f\v]+/g, ' ').trim();
  else s = s.trim();
  if (required && !s) invalidSpec(label + ' 不能为空');
  if (s.length > max) invalidSpec(label + ' 超过 ' + max + ' 个字符');
  return s;
}
export function optionalLine(value, label, max) { return cleanString(value, label, { max, oneLine: true }); }
export function stringList(raw, label, maxItems, maxChars) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) invalidSpec(label + ' 必须是字符串数组');
  if (raw.length > maxItems) invalidSpec(label + ' 最多 ' + maxItems + ' 项');
  return raw.map((x, i) => cleanString(x, label + '[' + i + ']', { max: maxChars, required: true }));
}
export function normalizeDetails(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) invalidSpec('details 必须是 {label,value} 数组');
  if (raw.length > 10) invalidSpec('details 最多 10 项');
  return raw.map((x, i) => {
    if (!isPlainObject(x)) invalidSpec('details[' + i + '] 必须是 {label,value}');
    const label = cleanString(x.label, 'details[' + i + '].label', { max: 60, required: true, oneLine: true });
    let v = x.value;
    if (typeof v === 'number' && Number.isFinite(v)) v = String(v);
    if (typeof v === 'boolean') v = String(v);
    const value = cleanString(v, 'details[' + i + '].value', { max: 500, required: true });
    return { label, value };
  });
}
export function normalizeTable(raw, label, { maxCols = 8, maxRows = 80, maxCell = 1200 } = {}) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) invalidSpec(label + ' 必须是 {columns,rows}');
  const rawCols = raw.columns;
  if (!Array.isArray(rawCols) || rawCols.length < 1 || rawCols.length > maxCols) invalidSpec(label + '.columns 必须为 1–' + maxCols + ' 列');
  const columns = rawCols.map((c, i) => {
    if (typeof c === 'string') return cleanString(c, label + '.columns[' + i + ']', { max: 120, required: true, oneLine: true });
    if (isPlainObject(c) && c.key === undefined && Object.keys(c).every((k) => ['label', 'title'].includes(k))) {
      return cleanString(c.label ?? c.title, label + '.columns[' + i + '].label', { max: 120, required: true, oneLine: true });
    }
    return invalidSpec(label + '.columns[' + i + '] 必须是列名字符串');
  });
  if (!Array.isArray(raw.rows) || raw.rows.length < 1 || raw.rows.length > maxRows) invalidSpec(label + '.rows 必须为 1–' + maxRows + ' 行');
  const rows = raw.rows.map((r, ri) => {
    if (!Array.isArray(r)) invalidSpec(label + '.rows[' + ri + '] 必须是数组');
    if (r.length !== columns.length) invalidSpec(label + '.rows[' + ri + '] 的列数必须等于 columns.length');
    return r.map((v, ci) => {
      const cell = label + '.rows[' + ri + '][' + ci + ']';
      if (typeof v === 'number') {
        if (!Number.isFinite(v)) invalidSpec(cell + ' 必须是有限数字');
        return String(Object.is(v, -0) ? 0 : v);
      }
      if (typeof v === 'boolean') return v ? '是' : '否';
      if (v === null || v === undefined) return '';
      if (typeof v === 'string') return cleanString(v, cell, { max: maxCell });
      return invalidSpec(cell + ' 只允许字符串、有限数字、布尔或空值');
    });
  });
  return { columns, rows };
}
function parseImageDimensions(kind, buf) {
  if (kind === 'png') {
    if (buf.length < 33 || !buf.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) invalidSpec('PNG 图片头无效');
    if (buf.subarray(12, 16).toString('ascii') !== 'IHDR') invalidSpec('PNG 缺少 IHDR');
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length < 12 || buf[0] !== 0xff || buf[1] !== 0xd8) invalidSpec('JPEG 图片头无效');
  let p = 2;
  while (p + 3 < buf.length) {
    if (buf[p] !== 0xff) { p += 1; continue; }
    while (p < buf.length && buf[p] === 0xff) p += 1;
    const marker = buf[p++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (p + 2 > buf.length) break;
    const len = buf.readUInt16BE(p);
    if (len < 2 || p + len > buf.length) invalidSpec('JPEG 段长度无效');
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      if (len < 7) invalidSpec('JPEG 尺寸段无效');
      return { height: buf.readUInt16BE(p + 3), width: buf.readUInt16BE(p + 5) };
    }
    p += len;
  }
  return invalidSpec('无法从 JPEG 读取有效尺寸');
}
export function normalizeImage(raw, label) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) invalidSpec(label + ' 必须是图片对象（dataUrl 或 mimeType+dataBase64）');
  if (raw.path !== undefined || raw.url !== undefined || raw.file !== undefined) invalidSpec(label + ' 不接受本机路径或远程 URL；只接受内联位图');
  let mime = '';
  let payload = '';
  if (typeof raw.dataUrl === 'string') {
    const m = raw.dataUrl.match(/^data:(image\/(?:png|jpeg|jpg));base64,([\s\S]+)$/i);
    if (!m) invalidSpec(label + '.dataUrl 只支持 data:image/png;base64,... 或 data:image/jpeg;base64,...');
    mime = m[1].toLowerCase(); payload = m[2];
  } else if (typeof raw.dataBase64 === 'string') {
    mime = String(raw.mimeType || raw.mime || '').toLowerCase();
    payload = raw.dataBase64;
  } else invalidSpec(label + ' 需要 dataUrl 或 mimeType+dataBase64');
  const kind = mime === 'image/png' ? 'png' : (mime === 'image/jpeg' || mime === 'image/jpg') ? 'jpeg' : null;
  if (!kind) invalidSpec(label + ' 仅支持 PNG 或 JPEG');
  payload = payload.replace(/\s+/g, '');
  if (!payload || payload.length > 2200000) invalidSpec(label + ' Base64 长度非法或超过约 1.5 MiB 上限');
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(payload)) invalidSpec(label + ' Base64 编码无效');
  const data = Buffer.from(payload, 'base64');
  if (data.length < 12 || data.length > MAX_IMAGE_BYTES) invalidSpec(label + ' 解码后的图片超过 1.5 MiB 或为空');
  const { width, height } = parseImageDimensions(kind, data);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE || width * height > MAX_IMAGE_PIXELS) invalidSpec(label + ' 图片尺寸超过本地上限（每边不超过 4096、总像素不超过 800 万）');
  const alt = optionalLine(raw.alt ?? raw.altText ?? raw.description, label + '.alt', 200);
  const caption = optionalLine(raw.caption, label + '.caption', 300);
  const widthPx = raw.widthPx === undefined || raw.widthPx === null ? null : Number(raw.widthPx);
  if (widthPx !== null && (!Number.isFinite(widthPx) || widthPx < 80 || widthPx > 600)) invalidSpec(label + '.widthPx 必须在 80–600 之间');
  return { kind, mimeType: kind === 'png' ? 'image/png' : 'image/jpeg', data, width, height, alt, caption, widthPx };
}
export function normalizeOutputName(raw, title, extension, fallback) {
  const ext = String(extension || '').toLowerCase();
  if (raw !== undefined && raw !== null && raw !== '') {
    if (typeof raw !== 'string') invalidSpec('outputName 必须是字符串');
    return validateArtifactFilename(raw, { extension: ext });
  }
  let base = [...title].filter((ch) => !/[<>:"/\\|?*\x00-\x1f\x7f]/.test(ch) && !BIDI_CONTROL.test(ch)).join('').replace(/\s+/g, '_').replace(/[. ]+$/g, '').replace(/^\.+/, '');
  if (!base || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) base = fallback;
  return validateArtifactFilename([...base].slice(0, 90).join('') + ext, { extension: ext });
}
export function normalizeTemplateVersion(raw) {
  const v = Number(raw ?? 1);
  if (!Number.isInteger(v) || v !== 1) invalidSpec('仅支持 templateVersion=1', 'office_template_unsupported');
  return v;
}
export function normalizeSources(raw) {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length > 30) invalidSpec('sources 最多 30 项');
  return list.map((x, i) => {
    if (typeof x === 'string') { const s = optionalLine(x, 'sources[' + i + ']', 1000); if (!s) invalidSpec('sources[' + i + '] 不能为空'); return s; }
    if (!isPlainObject(x)) invalidSpec('sources[' + i + '] 必须是字符串或 {label,url}');
    const label = optionalLine(x.label ?? x.title ?? '', 'sources[' + i + '].label', 500);
    const url = optionalLine(x.url ?? x.link ?? '', 'sources[' + i + '].url', 1000);
    if (!label && !url) invalidSpec('sources[' + i + '] 的 label/url 不能同时为空');
    if (/^(javascript|vbscript|data|file|cmd|powershell):/i.test(url)) invalidSpec('sources[' + i + '].url 协议不被允许');
    return label && url ? label + ' — ' + url : (label || url);
  });
}
