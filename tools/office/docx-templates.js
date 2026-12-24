import {
  OfficeError, invalidSpec, isPlainObject, cleanString, optionalLine, stringList,
  normalizeDetails, normalizeTable, normalizeImage, normalizeOutputName,
  normalizeTemplateVersion, normalizeSources,
} from './spec-helpers.js';
import { inspectOfficePackage } from './document-package.js';

// M2 Word 固定模板：版式由宿主控制，调用方只提交结构化内容和内联位图。
export const DOCX_LIBRARY_VERSION = '9.16.2';
export const DOCX_VISUAL_REVIEW_WARNING = '已完成 DOCX 包安全校验、ZIP 解包与 OOXML 回读；尚未在真实 Microsoft Word / WPS 中人工打开验收排版和显示。';
export const DOCX_TEMPLATES = [
  { id: 'report', version: 1, title: '调研报告', format: 'docx', description: '固定版式报告：导语、摘要、编号章节、表格/插图与来源附录。', themes: ['navy', 'teal', 'burgundy'] },
  { id: 'minutes', version: 1, title: '会议纪要', format: 'docx', description: '固定版式会议纪要：会议要素、逐项议题、待办表与来源附录。', themes: ['teal', 'navy', 'burgundy'] },
  { id: 'memo', version: 1, title: '事项备忘', format: 'docx', description: '固定版式备忘：关键要素、事项分节、清单与来源附录。', themes: ['burgundy', 'navy', 'teal'] },
];
const DEFS = {
  report: { label: '调研报告', eyebrow: '调研报告  /  RESEARCH REPORT', theme: 'navy', breaks: true, fallback: 'report' },
  minutes: { label: '会议纪要', eyebrow: '会议纪要  /  MEETING MINUTES', theme: 'teal', breaks: false, fallback: 'minutes' },
  memo: { label: '事项备忘', eyebrow: '事项备忘  /  BRIEFING MEMO', theme: 'burgundy', breaks: false, fallback: 'memo' },
};
const THEMES = {
  navy: { primary: '17324D', accent: '0E7490', ink: '1D2A35', muted: '566573', pale: 'EAF2F7', stripe: 'F5F8FA', border: 'D4DEE7', white: 'FFFFFF' },
  teal: { primary: '0D4A4A', accent: '0F766E', ink: '172B2B', muted: '526867', pale: 'E7F4F1', stripe: 'F4F9F8', border: 'CFE1DD', white: 'FFFFFF' },
  burgundy: { primary: '5E2434', accent: '9A4A3B', ink: '31272B', muted: '6B5B60', pale: 'F8ECEB', stripe: 'FBF6F5', border: 'E5D3D3', white: 'FFFFFF' },
};
const FONT = 'Aptos';
const HEAD_FONT = 'Aptos Display';
const MAX_SECTIONS = 12;
const MAX_TOTAL_CHARS = 200000;
const MAX_TABLES = 6;
const MAX_IMAGES = 4;

function lineOrFallback(raw, label, max, fallback) {
  const v = optionalLine(raw, label, max);
  return v || fallback;
}
function summaryList(raw) {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return stringList(list, 'summary', 10, 1500);
}
function countChars(value) {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) return value.reduce((n, x) => n + countChars(x), 0);
  if (value && typeof value === 'object') return Object.values(value).reduce((n, x) => n + countChars(x), 0);
  return 0;
}

export function normalizeDocxSpec(raw) {
  if (!isPlainObject(raw)) invalidSpec('Word 文档规格必须是 JSON 对象');
  const data = isPlainObject(raw.data) ? raw.data : {};
  let template = raw.template === undefined || raw.template === null ? '' : String(raw.template).trim().toLowerCase();
  if (!template) {
    const k = String(raw.kind ?? raw.format ?? '').trim().toLowerCase();
    if (k === 'docx' || k === 'word') template = 'report';
  }
  if (!DEFS[template]) invalidSpec('不支持的 Word 模板：' + String(template || '(未指定)') + '；可用 report、minutes、memo', 'office_template_unsupported');
  const def = DEFS[template];
  const templateVersion = normalizeTemplateVersion(raw.templateVersion ?? raw.template_version ?? 1);
  const title = cleanString(raw.title, 'title', { max: 120, required: true, oneLine: true });
  const subtitle = optionalLine(raw.subtitle, 'subtitle', 260);
  const themeName = raw.theme === undefined || raw.theme === null || raw.theme === '' ? def.theme : String(raw.theme).trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(THEMES, themeName)) invalidSpec('theme 只允许 navy、teal、burgundy');
  const header = lineOrFallback(raw.header, 'header', 160, (def.label + ' · ' + title).slice(0, 160));
  const footer = lineOrFallback(raw.footer, 'footer', 160, 'Stellar Lite · ' + def.label);
  const details = normalizeDetails(raw.details ?? data.details);
  const summary = summaryList(raw.summary ?? data.summary);
  const rawSections = raw.sections ?? data.sections;
  if (!Array.isArray(rawSections) || rawSections.length < 1 || rawSections.length > MAX_SECTIONS) invalidSpec('sections 必须为 1–' + MAX_SECTIONS + ' 个章节对象');
  let tableCount = 0;
  let imageCount = 0;
  const sections = rawSections.map((item, i) => {
    const label = 'sections[' + i + ']';
    if (!isPlainObject(item)) invalidSpec(label + ' 必须是章节对象');
    const heading = cleanString(item.heading, label + '.heading', { max: 180, required: true, oneLine: true });
    const paragraphs = stringList(item.paragraphs, label + '.paragraphs', 20, 4000);
    const bullets = stringList(item.bullets, label + '.bullets', 30, 600).map((x) => x.replace(/\s*\n+\s*/g, ' '));
    const table = normalizeTable(item.table, label + '.table', { maxCols: 6, maxRows: 60, maxCell: 1200 });
    if (table) tableCount += 1;
    const image = normalizeImage(item.image, label + '.image');
    if (image) imageCount += 1;
    if (!paragraphs.length && !bullets.length && !table && !image) invalidSpec(label + ' 至少包含 paragraphs、bullets、table、image 中的一项');
    let pageBreakBefore;
    if (item.pageBreakBefore !== undefined && item.pageBreakBefore !== null) {
      if (typeof item.pageBreakBefore !== 'boolean') invalidSpec(label + '.pageBreakBefore 必须是布尔值');
      pageBreakBefore = item.pageBreakBefore;
    } else pageBreakBefore = Boolean(def.breaks && i > 0);
    return { heading, paragraphs, bullets, table, image, pageBreakBefore };
  });
  if (tableCount > MAX_TABLES) invalidSpec('文档最多 ' + MAX_TABLES + ' 张内容表格');
  if (imageCount > MAX_IMAGES) invalidSpec('文档最多 ' + MAX_IMAGES + ' 张内联图片');
  const sources = normalizeSources(raw.sources ?? data.sources);
  const outputName = normalizeOutputName(raw.outputName ?? raw.filename, title, '.docx', def.fallback);
  const basedOnArtifactId = cleanString(raw.basedOnArtifactId ?? raw.based_on_artifact_id, 'basedOnArtifactId', { max: 120, oneLine: true });
  const normalized = { template, template_version: templateVersion, title, subtitle, theme: themeName, header, footer, details, summary, sections, sources, outputName, basedOnArtifactId };
  if (countChars(normalized) > MAX_TOTAL_CHARS) invalidSpec('Word 文档总文本量超过 ' + MAX_TOTAL_CHARS + ' 字符上限');
  return normalized;
}

function xmlUnescape(value) {
  return value.replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#([0-9]+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}
function normalizeWs(s) { return String(s).replace(/\s+/g, ' ').trim(); }
function inlineText(xml) {
  let out = '';
  const re = /<w:t(?=[\s>])[^>]*>([\s\S]*?)<\/w:t>|<w:(?:br|cr)\b[^>]*\/?>|<w:tab\b[^>]*\/?>/g;
  for (const m of xml.matchAll(re)) {
    if (m[0].startsWith('<w:tab')) out += '\t';
    else if (m[1] !== undefined) out += xmlUnescape(m[1]);
    else out += '\n';
  }
  return out;
}
function docParagraphs(xml) {
  return [...xml.matchAll(/<w:p(?=[\s>])[^>]*>([\s\S]*?)<\/w:p>/g)].map((m) => inlineText(m[1]));
}
function docTables(xml) {
  return [...xml.matchAll(/<w:tbl(?=[\s>])[^>]*>([\s\S]*?)<\/w:tbl>/g)].map((tbl) => (
    [...tbl[1].matchAll(/<w:tr(?=[\s>])[^>]*>([\s\S]*?)<\/w:tr>/g)].map((row) => (
      [...row[1].matchAll(/<w:tc(?=[\s>])[^>]*>([\s\S]*?)<\/w:tc>/g)].map((cell) => normalizeWs(docParagraphs(cell[1]).join('\n')))
    ))
  ));
}

function verifyDocx(buffer, spec) {
  const inspected = inspectOfficePackage('docx', buffer);
  const { zip, validation } = inspected;
  const docXml = zip.parts.get('word/document.xml').toString('utf8');
  const paragraphs = docParagraphs(docXml);
  const docPlain = normalizeWs(paragraphs.join('\n'));
  const actualTables = docTables(docXml);
  const c = THEMES[spec.theme];
  const expectedParagraphs = [];
  expectedParagraphs.push(DEFS[spec.template].eyebrow, spec.title);
  if (spec.subtitle) expectedParagraphs.push(spec.subtitle);
  if (spec.summary.length) { expectedParagraphs.push('摘要'); expectedParagraphs.push(...spec.summary); }
  for (const s of spec.sections) {
    expectedParagraphs.push(s.heading, ...s.paragraphs, ...s.bullets);
    if (s.image && s.image.caption) expectedParagraphs.push(s.image.caption);
  }
  if (spec.sources.length) { expectedParagraphs.push('附录 · 资料来源'); expectedParagraphs.push(...spec.sources); }
  const expectedTables = [];
  if (spec.details.length) expectedTables.push([['项目', '内容'], ...spec.details.map((d) => [d.label, d.value])].map((r) => r.map((x) => normalizeWs(x))));
  for (const s of spec.sections) if (s.table) expectedTables.push([s.table.columns, ...s.table.rows].map((r) => r.map((x) => normalizeWs(x))));
  for (const d of spec.details) expectedParagraphs.push(d.label, d.value);
  const errors = [];
  for (const expected of expectedParagraphs) {
    const needle = normalizeWs(expected);
    if (needle && !docPlain.includes(needle)) errors.push('缺少或改动了正文文本：' + needle.slice(0, 60));
  }
  if (actualTables.length !== expectedTables.length) errors.push('表格数量不符：期望 ' + expectedTables.length + '，实际 ' + actualTables.length);
  let cellsChecked = 0;
  for (let ti = 0; ti < Math.min(actualTables.length, expectedTables.length); ti += 1) {
    const exp = expectedTables[ti]; const act = actualTables[ti];
    if (exp.length !== act.length) { errors.push('第 ' + (ti + 1) + ' 张表行数不符'); continue; }
    for (let ri = 0; ri < exp.length; ri += 1) {
      if (exp[ri].length !== act[ri].length) { errors.push('第 ' + (ti + 1) + ' 张表第 ' + (ri + 1) + ' 行列数不符'); continue; }
      for (let ci = 0; ci < exp[ri].length; ci += 1) {
        cellsChecked += 1;
        if (normalizeWs(exp[ri][ci]) !== act[ri][ci]) errors.push('第 ' + (ti + 1) + ' 张表 (' + (ri + 1) + ',' + (ci + 1) + ') 文本不符');
      }
    }
  }
  const allImages = [];
  for (const s of spec.sections) if (s.image) allImages.push(s.image);
  const drawingMatches = [...docXml.matchAll(/<w:drawing(?=[\s>])[^>]*>([\s\S]*?)<\/w:drawing>/g)];
  const docPrs = [...docXml.matchAll(/<wp:docPr\b[^>]*>/g)].map((m) => m[0]);
  if (drawingMatches.length !== allImages.length) errors.push('内联图片数量不符：期望 ' + allImages.length + '，实际 ' + drawingMatches.length);
  const mediaEntries = [...zip.parts.keys()].filter((n) => /^word\/media\/[^/]+$/i.test(n));
  if (mediaEntries.length !== allImages.length) errors.push('嵌入媒体数量不符：期望 ' + allImages.length + '，实际 ' + mediaEntries.length);
  let altChecked = 0;
  for (let i = 0; i < allImages.length; i += 1) {
    const tag = docPrs[i] || '';
    const dm = tag.match(/\bdescr="([^"]*)"/);
    const actualAlt = dm ? xmlUnescape(dm[1]) : '';
    const expectedAlt = allImages[i].alt || allImages[i].caption || spec.title + ' 插图';
    if (actualAlt !== expectedAlt) errors.push('第 ' + (i + 1) + ' 张图片的替代文字不符');
    else altChecked += 1;
  }
  const headerFiles = [...zip.parts.keys()].filter((n) => /^word\/header\d*\.xml$/i.test(n)).sort();
  const footerFiles = [...zip.parts.keys()].filter((n) => /^word\/footer\d*\.xml$/i.test(n)).sort();
  let headerChecked = false; let footerChecked = false; let pageFields = 0;
  if (headerFiles.length) {
    const headerText = normalizeWs(headerFiles.map((n) => docParagraphs(zip.parts.get(n).toString('utf8')).join(' ')).join(' '));
    headerChecked = headerText.includes(normalizeWs(spec.header));
    if (!headerChecked) errors.push('页眉文本不符');
  } else errors.push('缺少页眉部件');
  if (footerFiles.length) {
    const footerXml = footerFiles.map((n) => zip.parts.get(n).toString('utf8')).join('\n');
    const footerText = normalizeWs(footerFiles.map((n) => docParagraphs(zip.parts.get(n).toString('utf8')).join(' ')).join(' '));
    const instr = [...footerXml.matchAll(/<w:instrText\b[^>]*>([\s\S]*?)<\/w:instrText>/g)].map((m) => xmlUnescape(m[1]).trim());
    pageFields = instr.filter((x) => x === 'PAGE' || x === 'NUMPAGES').length;
    footerChecked = footerText.includes(normalizeWs(spec.footer)) && pageFields >= 2;
    if (!footerChecked) errors.push('页脚文本或 PAGE/NUMPAGES 字段缺失');
  } else errors.push('缺少页脚部件');
  const expectedBreaks = spec.sections.filter((s) => s.pageBreakBefore).length + (spec.sources.length ? 1 : 0);
  const actualBreaks = (docXml.match(/<w:pageBreakBefore(?=[\s/>])/g) || []).length + (docXml.match(/<w:br\b[^>]*w:type="page"/g) || []).length;
  if (actualBreaks !== expectedBreaks) errors.push('分页数不符：期望 ' + expectedBreaks + '，实际 ' + actualBreaks);
  const hasStyles = zip.parts.has('word/styles.xml');
  if (!hasStyles) errors.push('缺少 styles.xml');
  const reopened = {
    passed: errors.length === 0, method: 'zip-unpack+ooxml-readback',
    text_fragments_expected: expectedParagraphs.filter((x) => normalizeWs(x)).length,
    paragraphs_seen: paragraphs.filter((x) => normalizeWs(x)).length,
    tables_checked: actualTables.length, table_cells_checked: cellsChecked,
    images_checked: allImages.length, image_alt_texts_checked: altChecked,
    header_checked: headerChecked, footer_page_fields_checked: footerChecked,
    page_fields: pageFields, page_breaks: actualBreaks,
    sources_checked: spec.sources.length,
  };
  if (errors.length) throw new OfficeError('DOCX 回读校验失败：' + errors.slice(0, 4).join('；'), 'office_docx_readback_failed');
  return { validation, reopened, checks: { package: true, reopened: true, visual_review: 'not_performed' } };
}

function makeTextRun(D, text, opts = {}) {
  return new D.TextRun(Object.assign({ text }, opts));
}
function inlineRuns(D, text, opts = {}) {
  const parts = String(text).split('\n');
  return parts.map((line, i) => {
    const o = Object.assign({}, opts); if (i > 0) o.break = 1;
    return makeTextRun(D, line, o);
  });
}
function cellOf(D, text, cols, colors, kind) {
  const header = kind === 'header'; const label = kind === 'label';
  const fill = header ? colors.primary : label ? colors.pale : colors.white;
  const size = label ? 18 : header ? 18 : 19;
  const color = header ? colors.white : label ? colors.primary : colors.ink;
  const runs = inlineRuns(D, text, { size, bold: header || label, color, font: FONT });
  return new D.TableCell({
    width: { size: Math.floor(100 / cols), type: D.WidthType.PERCENTAGE },
    shading: { fill, type: D.ShadingType.CLEAR, color: 'auto' },
    verticalAlign: D.VerticalAlign.CENTER,
    margins: { top: 90, bottom: 90, left: 120, right: 120 },
    children: [new D.Paragraph({ children: runs, spacing: { before: 0, after: 0, line: 280 } })],
  });
}
function buildTable(D, columns, rows, colors, { labelColumn = false } = {}) {
  const cols = columns.length;
  const border = { style: D.BorderStyle.SINGLE, size: 4, color: colors.border };
  const tableRows = [];
  tableRows.push(new D.TableRow({ tableHeader: true, cantSplit: true, children: columns.map((label) => cellOf(D, label, cols, colors, 'header')) }));
  rows.forEach((row, ri) => {
    tableRows.push(new D.TableRow({
      cantSplit: true,
      children: row.map((cell, ci) => cellOf(D, cell, cols, colors, labelColumn && ci === 0 ? 'label' : (ri % 2 ? 'stripe' : 'body'))),
    }));
  });
  return new D.Table({
    width: { size: 100, type: D.WidthType.PERCENTAGE },
    borders: { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border },
    rows: tableRows,
  });
}

export async function buildDocxWorkbook(rawSpec, { docx: D, agentName = '' } = {}) {
  if (!D || typeof D.Document !== 'function' || typeof D.Packer?.toBuffer !== 'function') throw new OfficeError('Word 生成库接口不可用', 'office_dependency_missing');
  const creator = String(agentName || '').trim() ? `Stellar Lite · ${String(agentName).trim()}` : 'Stellar Lite';
  const spec = normalizeDocxSpec(rawSpec);
  const def = DEFS[spec.template];
  const c = THEMES[spec.theme];
  const children = [];
  const spacingBody = { before: 0, after: 130, line: 330 };
  const addPara = (text, opts = {}) => children.push(new D.Paragraph(Object.assign({ children: inlineRuns(D, text, { size: 21, color: c.ink, font: FONT }) }, opts)));
  children.push(new D.Paragraph({ spacing: { before: 0, after: 100 }, children: [makeTextRun(D, def.eyebrow, { size: 18, bold: true, color: c.accent, font: FONT, characterSpacing: 30 })] }));
  children.push(new D.Paragraph({
    heading: D.HeadingLevel.TITLE, spacing: { before: 40, after: 100 },
    children: [makeTextRun(D, spec.title, { size: 46, bold: true, color: c.primary, font: HEAD_FONT })],
  }));
  if (spec.subtitle) addPara(spec.subtitle, { spacing: { before: 0, after: 240, line: 300 }, children: inlineRuns(D, spec.subtitle, { size: 23, color: c.muted, font: FONT }) });
  children.push(new D.Paragraph({ spacing: { before: 0, after: 180 }, border: { bottom: { style: D.BorderStyle.SINGLE, size: 12, color: c.accent } }, children: [makeTextRun(D, ' ', { size: 4, color: c.accent, font: FONT })] }));
  if (spec.details.length) {
    const rows = spec.details.map((d) => [d.label, d.value]);
    const cols = ['项目', '内容'];
    const border = { style: D.BorderStyle.SINGLE, size: 4, color: c.border };
    const tableRows = [new D.TableRow({ tableHeader: true, cantSplit: true, children: cols.map((label) => cellOf(D, label, 2, c, 'header')) })];
    for (const row of rows) tableRows.push(new D.TableRow({ cantSplit: true, children: [cellOf(D, row[0], 2, c, 'label'), cellOf(D, row[1], 2, c, 'body')] }));
    children.push(new D.Table({ width: { size: 100, type: D.WidthType.PERCENTAGE }, borders: { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border }, rows: tableRows }));
    children.push(new D.Paragraph({ spacing: { before: 0, after: 80 }, children: [makeTextRun(D, '', { size: 4 })] }));
  }
  const addSectionHeading = (text, pageBreakBefore) => children.push(new D.Paragraph({
    heading: D.HeadingLevel.HEADING_1, pageBreakBefore: Boolean(pageBreakBefore), keepNext: true,
    spacing: { before: 280, after: 150 },
    children: [makeTextRun(D, text, { size: 30, bold: true, color: c.primary, font: HEAD_FONT })],
  }));
  if (spec.summary.length) {
    addSectionHeading('摘要', false);
    for (const p of spec.summary) addPara(p, { spacing: spacingBody });
  }
  spec.sections.forEach((s, si) => {
    addSectionHeading(String(si + 1).padStart(2, '0') + '  ' + s.heading, s.pageBreakBefore);
    for (const p of s.paragraphs) addPara(p, { spacing: spacingBody });
    for (const b of s.bullets) children.push(new D.Paragraph({ bullet: { level: 0 }, spacing: { before: 0, after: 75, line: 310 }, children: inlineRuns(D, b, { size: 21, color: c.ink, font: FONT }) }));
    if (s.table) {
      children.push(buildTable(D, s.table.columns, s.table.rows, c));
      children.push(new D.Paragraph({ spacing: { before: 40, after: 100 }, children: [makeTextRun(D, '', { size: 4 })] }));
    }
    if (s.image) {
      const img = s.image; const maxWidth = 600;
      const width = img.widthPx || Math.min(img.width, maxWidth);
      const height = Math.max(1, Math.round(width * img.height / img.width));
      const alt = img.alt || img.caption || spec.title + ' 插图';
      children.push(new D.Paragraph({
        alignment: D.AlignmentType.CENTER, spacing: { before: 80, after: img.caption ? 60 : 130 },
        children: [new D.ImageRun({ data: img.data, transformation: { width, height }, type: img.kind, altText: { title: alt, description: alt } })],
      }));
      if (img.caption) children.push(new D.Paragraph({ alignment: D.AlignmentType.CENTER, spacing: { before: 0, after: 150 }, children: [makeTextRun(D, img.caption, { size: 18, italics: true, color: c.muted, font: FONT })] }));
    }
  });
  if (spec.sources.length) {
    addSectionHeading('附录 · 资料来源', true);
    spec.sources.forEach((source, i) => {
      children.push(new D.Paragraph({ spacing: { before: 0, after: 90, line: 300 }, children: [
        makeTextRun(D, '[' + (i + 1) + '] ', { size: 19, bold: true, color: c.accent, font: FONT }),
        makeTextRun(D, source, { size: 19, color: c.ink, font: FONT }),
      ] }));
    });
  }
  // Header/footer cannot contain blank pages; footer page numbering is native Word fields, not literal page counts.
  const header = new D.Header({ children: [new D.Paragraph({ alignment: D.AlignmentType.RIGHT, spacing: { after: 0 }, children: [makeTextRun(D, spec.header, { size: 16, color: c.muted, font: FONT })] })] });
  const footerChildren = [
    makeTextRun(D, spec.footer + '   ·   第 ', { size: 16, color: c.muted, font: FONT }),
    new D.TextRun({ children: [D.PageNumber.CURRENT], size: 16, color: c.muted, font: FONT }),
    makeTextRun(D, ' 页，共 ', { size: 16, color: c.muted, font: FONT }),
    new D.TextRun({ children: [D.PageNumber.TOTAL_PAGES], size: 16, color: c.muted, font: FONT }),
    makeTextRun(D, ' 页', { size: 16, color: c.muted, font: FONT }),
  ];
  const footer = new D.Footer({ children: [new D.Paragraph({ alignment: D.AlignmentType.CENTER, spacing: { after: 0 }, children: footerChildren })] });
  const doc = new D.Document({
    creator, lastModifiedBy: creator, title: spec.title, subject: def.label + ' · 固定模板 v1',
    description: '由 Stellar Lite 受管办公产物库生成的 Word 文档；正文与来源按纯文本处理。',
    features: { updateFields: true },
    sections: [{
      properties: {
        page: { size: { width: 11906, height: 16838 }, margin: { top: 1134, bottom: 1134, left: 1134, right: 1134, header: 600, footer: 600 } },
      },
      headers: { default: header }, footers: { default: footer },
      children,
    }],
  });
  const bytes = await D.Packer.toBuffer(doc);
  const checks = verifyDocx(bytes, spec);
  const verification = {
    passed: true, template: spec.template, template_version: spec.template_version,
    checks: checks.checks, reopened: checks.reopened, package_validation: checks.validation,
    visual_review: 'not_performed', note: DOCX_VISUAL_REVIEW_WARNING,
  };
  return {
    bytes, template: spec.template, template_version: spec.template_version, title: spec.title,
    filename: spec.outputName, mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    library: { name: 'docx', version: DOCX_LIBRARY_VERSION }, verification, warnings: [DOCX_VISUAL_REVIEW_WARNING],
    source_summary: 'Word ' + spec.template + ' v1：' + spec.sections.length + ' 个章节；内容经 OOXML 回读核对，不代表外部事实已核实。',
    result: { sections: spec.sections.length, summary_items: spec.summary.length, details: spec.details.length, sources: spec.sources.length, theme: spec.theme, outputName: spec.outputName, basedOnArtifactId: spec.basedOnArtifactId || '' },
    _spec: spec,
  };
}

export { OfficeError };
