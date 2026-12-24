import {
  OfficeError, invalidSpec, isPlainObject, cleanString, optionalLine, stringList,
  normalizeDetails, normalizeTable, normalizeImage, normalizeOutputName,
  normalizeTemplateVersion,
} from './spec-helpers.js';
import { inspectOfficePackage } from './document-package.js';

// M2 PowerPoint 固定 16:9 模板：宿主决定坐标、字号和版式；调用方只提交结构化页面。
export const PPTX_LIBRARY_VERSION = '4.0.1';
export const PPTX_VISUAL_REVIEW_WARNING = '已完成 PPTX 包安全校验、ZIP 解包与 OOXML 回读；尚未在真实 Microsoft PowerPoint / WPS 中人工打开验收排版和显示。';
export const PPTX_TEMPLATES = [
  { id: 'briefing', version: 1, title: '汇报演示', format: 'pptx', description: '深色商务汇报：封面、自动目录、章节分隔页、要点/表格/图表/图片页。', themes: ['midnight', 'paper', 'forest'] },
  { id: 'review', version: 1, title: '项目复盘', format: 'pptx', description: '纸感复盘模板：封面、目录、章节页、要点页和数据图表页。', themes: ['paper', 'midnight', 'forest'] },
  { id: 'status_update', version: 1, title: '进展同步', format: 'pptx', description: '进展同步模板：封面、目录、阶段分隔页、指标图表与里程碑表。', themes: ['forest', 'midnight', 'paper'] },
];
const DEFS = {
  briefing: { label: '汇报', eyebrow: 'EXECUTIVE BRIEFING', theme: 'midnight', closingTitle: '讨论与下一步', fallback: 'briefing' },
  review: { label: '复盘', eyebrow: 'PROJECT REVIEW', theme: 'paper', closingTitle: '下一步行动', fallback: 'review' },
  status_update: { label: '进展同步', eyebrow: 'STATUS UPDATE', theme: 'forest', closingTitle: '下一里程碑', fallback: 'status_update' },
};
const THEMES = {
  midnight: { background: '0B1B2B', surface: '122B40', surfaceAlt: '17364F', text: 'F2F7FB', muted: '9DB3C8', accent: '3DD6C6', accentText: '032E31', line: '29465D', header: '0F766E', headerText: 'F8FFFD', tableStripe: '153249', chartColors: ['2DD4BF', '7DB9FF', 'F7C55D', 'F48FB1', 'B7A5FF'] },
  paper: { background: 'F7F2E9', surface: 'FFFDF8', surfaceAlt: 'EFE5D8', text: '29221D', muted: '6B6057', accent: 'B6522D', accentText: 'FFFFFF', line: 'D7C8B8', header: '3C2F27', headerText: 'FFFDF8', tableStripe: 'F2EADF', chartColors: ['B6522D', '2F6F6B', 'C89224', '745B91', '6D8A4E'] },
  forest: { background: '0C231D', surface: '12352C', surfaceAlt: '1A4439', text: 'F0F7F2', muted: 'A6C5BA', accent: 'F2C95C', accentText: '2B2308', line: '2E554A', header: '1E6656', headerText: 'F7FFFA', tableStripe: '163E34', chartColors: ['F2C95C', '65D8A6', '7CC7F2', 'F09A72', 'B9A2FF'] },
};
const FONT = 'Aptos';
const HEAD_FONT = 'Aptos Display';
const MAX_SECTIONS = 12;
const MAX_TOTAL_CHARS = 180000;
const MAX_TABLES = 6;
const MAX_CHARTS = 6;
const MAX_IMAGES = 4;
const SLIDE_W = 13.333;
const SLIDE_H = 7.5;
const MARGIN_X = 0.68;
const CONTENT_W = 11.97;
const BULLET_X = 1.16;
const BULLET_W = 11.47;
const FOOTER_Y = 7.04;

function normalizePptDetails(raw) {
  const list = normalizeDetails(raw);
  if (list.length > 6) invalidSpec('details 最多 6 项');
  return list.map((d, i) => {
    const label = d.label.replace(/\s+/g, ' ').trim();
    const value = d.value.replace(/\s+/g, ' ').trim();
    if ([...label].length > 30) invalidSpec('details[' + i + '].label 超过 30 个字符');
    if ([...value].length > 90) invalidSpec('details[' + i + '].value 超过 90 个字符');
    return { label, value };
  });
}
function charUnits(s) {
  let u = 0;
  for (const ch of String(s)) {
    const cp = ch.codePointAt(0);
    if (ch === '\n') continue;
    if (cp < 128) u += 0.56;
    else if (cp >= 0x3000) u += 1;
    else u += 0.8;
  }
  return u;
}
function estimateLines(text, widthInches, fontSize) {
  const perLine = Math.max(4, Math.floor(widthInches / (fontSize / 72)));
  let lines = 0;
  for (const part of String(text).split('\n')) lines += Math.max(1, Math.ceil(charUnits(part) / perLine));
  return Math.max(1, lines);
}
function layoutBullets(bullets, lead) {
  const n = bullets.length;
  const yStart = lead ? 2.12 : 1.76;
  const bottom = 6.72;
  const gap = 0.08;
  const rowH = (bottom - yStart - gap * (n - 1)) / n;
  for (const fs of [23, 21, 20, 19, 18, 17, 16, 15, 14, 13]) {
    const maxHeight = Math.max(...bullets.map((b) => estimateLines(b, BULLET_W, fs) * fs * 1.28 / 72));
    if (maxHeight <= rowH) return { fontSize: fs, rowH, yStart, gap };
  }
  return invalidSpec('bullet 文字在当前固定版式中放不下，请减少条目或缩短文字', 'office_ppt_capacity_exceeded');
}
function layoutTable(table, lead) {
  const cols = table.columns.length;
  const dataRows = table.rows.length;
  const cells = cols * (dataRows + 1);
  const fontSize = cols >= 5 || cells > 24 ? 11 : (cols >= 4 || cells > 12 ? 12 : 14);
  const colW = Array(cols).fill(CONTENT_W / cols);
  const usable = Math.max(0.35, colW[0] - 0.12);
  const allRows = [table.columns, ...table.rows];
  const rowH = allRows.map((row, ri) => {
    let maxLines = 1;
    for (const cell of row) {
      let units = 0;
      for (const line of String(cell).split('\n')) units += charUnits(line);
      if (ri === 0) units *= 1.08;
      const perLine = Math.max(3, Math.floor(usable / (fontSize / 72)));
      maxLines = Math.max(maxLines, Math.max(1, Math.ceil(units / perLine)));
    }
    return Number(Math.max(ri === 0 ? 0.42 : 0.38, maxLines * fontSize * 1.26 / 72 + 0.14).toFixed(3));
  });
  const totalHeight = rowH.reduce((a, b) => a + b, 0);
  const limit = lead ? 4.42 : 4.9;
  if (totalHeight > limit) return invalidSpec('表格内容超出单页固定版式容量，请减少行列或缩短文字', 'office_ppt_capacity_exceeded');
  return { fontSize, colW, rowH, totalHeight };
}

function normalizePptxChart(raw, label) {
  if (!isPlainObject(raw)) invalidSpec(label + ' 必须是 {type,categories,series} 对象');
  let type = String(raw.type ?? 'bar').trim().toLowerCase();
  if (type === 'column' || type === 'column_chart') type = 'bar';
  if (!['bar', 'line', 'pie'].includes(type)) invalidSpec(label + '.type 只支持 bar、line、pie');
  const categories = stringList(raw.categories ?? raw.labels, label + '.categories', 12, 60);
  if (categories.length < 2) invalidSpec(label + '.categories 至少需要 2 个分类');
  const rawSeries = raw.series;
  if (!Array.isArray(rawSeries) || rawSeries.length < 1 || rawSeries.length > 4) invalidSpec(label + '.series 必须为 1–4 组数据');
  const series = rawSeries.map((s, i) => {
    const sl = label + '.series[' + i + ']';
    if (!isPlainObject(s)) invalidSpec(sl + ' 必须是 {name,values}');
    const name = cleanString(s.name, sl + '.name', { max: 60, required: true, oneLine: true });
    if (!Array.isArray(s.values) || s.values.length !== categories.length) invalidSpec(sl + '.values 的长度必须等于 categories.length');
    const values = s.values.map((v, j) => {
      if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 1e12) invalidSpec(sl + '.values[' + j + '] 必须是有限数字');
      return v;
    });
    return { name, values };
  });
  if (type === 'pie') {
    if (series.length !== 1) invalidSpec('pie 图只允许 1 组系列');
    if (series[0].values.some((v) => v < 0) || series[0].values.reduce((a, b) => a + b, 0) <= 0) invalidSpec('pie 图数值不能为负且总和必须大于 0');
  }
  return { type, categories, series };
}

export function normalizePptxSpec(raw, { agentName = '' } = {}) {
  if (!isPlainObject(raw)) invalidSpec('PPT 规格必须是 JSON 对象');
  const data = isPlainObject(raw.data) ? raw.data : {};
  const template = String(raw.template ?? '').trim().toLowerCase();
  if (!DEFS[template]) invalidSpec('不支持的 PPT 模板：' + (template || '(未指定)') + '；可用 briefing、review、status_update', 'office_template_unsupported');
  const def = DEFS[template];
  const templateVersion = normalizeTemplateVersion(raw.templateVersion ?? raw.template_version ?? 1);
  const title = cleanString(raw.title, 'title', { max: 100, required: true, oneLine: true });
  const subtitle = optionalLine(raw.subtitle, 'subtitle', 140);
  const eyebrow = optionalLine(raw.eyebrow, 'eyebrow', 80) || def.eyebrow;
  const theme = raw.theme === undefined || raw.theme === null || raw.theme === '' ? def.theme : String(raw.theme).trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(THEMES, theme)) invalidSpec('theme 只允许 midnight、paper、forest');
  const author = optionalLine(raw.author, 'author', 80);
  const cleanAgent = String(agentName || '').trim();
  const defaultFooter = cleanAgent ? `Stellar Lite · ${cleanAgent}` : 'Stellar Lite';
  const footer = optionalLine(raw.footer, 'footer', 100) || (author ? author + '  ·  Stellar Lite' : defaultFooter);
  const details = normalizePptDetails(raw.details ?? data.details);
  const rawSections = raw.sections ?? data.sections;
  if (!Array.isArray(rawSections) || rawSections.length < 1 || rawSections.length > MAX_SECTIONS) invalidSpec('sections 必须为 1–' + MAX_SECTIONS + ' 个页面对象');
  const seen = { divider: 0, bullets: 0, table: 0, chart: 0, image: 0 };
  const sections = rawSections.map((item, i) => {
    const label = 'sections[' + i + ']';
    if (!isPlainObject(item)) invalidSpec(label + ' 必须是页面对象');
    const heading = cleanString(item.heading, label + '.heading', { max: 64, required: true, oneLine: true });
    const notes = cleanString(item.notes, label + '.notes', { max: 1500 });
    const explicit = item.kind ?? item.type;
    let type;
    if (explicit !== undefined && explicit !== null && explicit !== '') {
      const key = String(explicit).trim().toLowerCase();
      const aliases = { bullets: 'bullets', text: 'bullets', list: 'bullets', content: 'auto', auto: 'auto', divider: 'divider', section: 'divider', table: 'table', chart: 'chart', image: 'image' };
      type = aliases[key];
      if (!type) invalidSpec(label + '.kind 不支持：' + key + '；可用 bullets、table、chart、image、divider');
    }
    const hasVisual = { table: item.table !== undefined && item.table !== null, chart: item.chart !== undefined && item.chart !== null, image: item.image !== undefined && item.image !== null };
    if (type === undefined || type === 'auto') {
      if (item.divider === true) type = 'divider';
      else {
        const visuals = Object.keys(hasVisual).filter((k) => hasVisual[k]);
        if (visuals.length > 1) invalidSpec(label + ' 每页只能提交 table、chart、image 中的一种视觉对象');
        type = visuals.length ? visuals[0] : 'bullets';
      }
    }
    if (type === 'divider') {
      if (item.bullets || hasVisual.table || hasVisual.chart || hasVisual.image) invalidSpec(label + ' 是章节分隔页，只能包含 heading、subtitle、notes');
      const sub = optionalLine(item.subtitle ?? item.lead ?? '', label + '.subtitle', 120);
      seen.divider += 1;
      return { type, heading, subtitle: sub, notes };
    }
    if (type === 'bullets') {
      if (hasVisual.table || hasVisual.chart || hasVisual.image) invalidSpec(label + ' 的 kind=bullets 页面不接受 table、chart、image');
      const lead = optionalLine(item.lead ?? item.summary ?? '', label + '.lead', 160);
      const rawBullets = item.bullets;
      if (!Array.isArray(rawBullets) || rawBullets.length < 1 || rawBullets.length > 6) invalidSpec(label + '.bullets 必须为 1–6 条');
      const bullets = rawBullets.map((b, j) => cleanString(b, label + '.bullets[' + j + ']', { max: 120, required: true, oneLine: true }));
      if (bullets.reduce((n, b) => n + b.length, 0) > 560) invalidSpec(label + '.bullets 总字数超过 560，请拆页', 'office_ppt_capacity_exceeded');
      layoutBullets(bullets, lead);
      seen.bullets += 1;
      return { type, heading, lead, bullets, notes };
    }
    if (type === 'table') {
      if (!hasVisual.table || hasVisual.chart || hasVisual.image) invalidSpec(label + ' 的 kind=table 需要且只接受 table');
      if (item.bullets !== undefined) invalidSpec(label + ' 的表格页不接受 bullets，简短说明请用 lead');
      const lead = optionalLine(item.lead ?? item.summary ?? '', label + '.lead', 140);
      const table = normalizeTable(item.table, label + '.table', { maxCols: 5, maxRows: 8, maxCell: 120 });
      layoutTable(table, lead);
      seen.table += 1;
      return { type, heading, lead, table, notes };
    }
    if (type === 'chart') {
      if (!hasVisual.chart || hasVisual.table || hasVisual.image) invalidSpec(label + ' 的 kind=chart 需要且只接受 chart');
      if (item.bullets !== undefined) invalidSpec(label + ' 的图表页不接受 bullets，简短说明请用 lead');
      const lead = optionalLine(item.lead ?? item.summary ?? '', label + '.lead', 140);
      const chart = normalizePptxChart(item.chart, label + '.chart');
      seen.chart += 1;
      return { type, heading, lead, chart, notes };
    }
    if (type === 'image') {
      if (!hasVisual.image || hasVisual.table || hasVisual.chart) invalidSpec(label + ' 的 kind=image 需要且只接受 image');
      if (item.bullets !== undefined) invalidSpec(label + ' 的图片页不接受 bullets，简短说明请用 lead 或 caption');
      const lead = optionalLine(item.lead ?? item.summary ?? '', label + '.lead', 140);
      let imageInput = item.image;
      if (isPlainObject(imageInput)) {
        imageInput = Object.assign({}, imageInput);
        if (item.alt !== undefined && imageInput.alt === undefined) imageInput.alt = item.alt;
        if (item.caption !== undefined && imageInput.caption === undefined) imageInput.caption = item.caption;
        if (imageInput.widthPx !== undefined && imageInput.widthPx !== null) invalidSpec(label + ' 的 PPT 图片页由固定模板适配宽高，不接受 widthPx');
      }
      const image = normalizeImage(imageInput, label + '.image');
      if (!image) invalidSpec(label + '.image 不能为空');
      if ([...image.caption].length > 120) invalidSpec(label + '.image.caption 超过 120 个字符');
      seen.image += 1;
      return { type, heading, lead, image, notes };
    }
    return invalidSpec(label + ' 无法确定页面类型');
  });
  if (seen.table > MAX_TABLES) invalidSpec('PPT 最多 ' + MAX_TABLES + ' 个表格页');
  if (seen.chart > MAX_CHARTS) invalidSpec('PPT 最多 ' + MAX_CHARTS + ' 个图表页');
  if (seen.image > MAX_IMAGES) invalidSpec('PPT 最多 ' + MAX_IMAGES + ' 个图片页');
  const agendaRaw = raw.agenda ?? raw.showAgenda;
  if (agendaRaw !== undefined && agendaRaw !== null && typeof agendaRaw !== 'boolean') invalidSpec('agenda 必须是布尔值');
  const agenda = typeof agendaRaw === 'boolean' ? agendaRaw : sections.length >= 2;
  let closing = null;
  if (raw.closing !== undefined && raw.closing !== null && raw.closing !== false) {
    if (raw.closing === true) closing = { title: def.closingTitle, subtitle: '', notes: '' };
    else if (isPlainObject(raw.closing)) {
      closing = {
        title: cleanString(raw.closing.title ?? def.closingTitle, 'closing.title', { max: 70, required: true, oneLine: true }),
        subtitle: optionalLine(raw.closing.subtitle, 'closing.subtitle', 140),
        notes: cleanString(raw.closing.notes, 'closing.notes', { max: 1500 }),
      };
    } else invalidSpec('closing 必须是对象、true 或 false');
  }
  const outputName = normalizeOutputName(raw.outputName ?? raw.filename, title, '.pptx', def.fallback);
  const basedOnArtifactId = cleanString(raw.basedOnArtifactId ?? raw.based_on_artifact_id, 'basedOnArtifactId', { max: 120, oneLine: true });
  const normalized = { template, template_version: templateVersion, title, subtitle, eyebrow, theme, author, footer, details, agenda, sections, closing, outputName, basedOnArtifactId };
  if (countChars(normalized) > MAX_TOTAL_CHARS) invalidSpec('PPT 文档总文本量超过 ' + MAX_TOTAL_CHARS + ' 字符上限');
  return normalized;
}
function countChars(value) {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) return value.reduce((n, x) => n + countChars(x), 0);
  if (value && typeof value === 'object') return Object.values(value).reduce((n, x) => n + countChars(x), 0);
  return 0;
}

function xmlUnescape(value) {
  return value.replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#([0-9]+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}
function normalizeWs(s) { return String(s).replace(/\s+/g, ' ').trim(); }
function xmlParagraphs(xml) {
  const out = [];
  for (const m of xml.matchAll(/<a:p(?=[\s>])[^>]*>([\s\S]*?)<\/a:p>/g)) {
    const txt = [...m[1].matchAll(/<a:t(?=[\s>])[^>]*>([\s\S]*?)<\/a:t>/g)].map((t) => xmlUnescape(t[1])).join('');
    out.push(txt);
  }
  return out;
}
function slideText(xml) { return normalizeWs(xmlParagraphs(xml).join('\n')); }
function tableMatrixFromXml(xml) {
  const tables = [];
  for (const m of xml.matchAll(/<a:tbl(?=[\s>])[^>]*>([\s\S]*?)<\/a:tbl>/g)) {
    const rows = [];
    for (const r of m[1].matchAll(/<a:tr(?=[\s>])[^>]*>([\s\S]*?)<\/a:tr>/g)) {
      const cells = [];
      for (const c of r[1].matchAll(/<a:tc(?=[\s>])[^>]*>([\s\S]*?)<\/a:tc>/g)) cells.push(normalizeWs(xmlParagraphs(c[1]).join('\n')));
      rows.push(cells);
    }
    tables.push(rows);
  }
  return tables;
}
function resolveRel(basePart, target) {
  const baseDir = basePart.includes('/') ? basePart.slice(0, basePart.lastIndexOf('/')) : '';
  const segs = (baseDir ? baseDir.split('/') : []).concat(target.split('/'));
  const out = [];
  for (const s of segs) { if (!s || s === '.') continue; if (s === '..') out.pop(); else out.push(s); }
  return out.join('/');
}
function notesForSlide(zip, slidePart) {
  const relPart = slidePart.replace(/^(.*\/)([^/]+)$/, '$1_rels/$2.rels');
  const relXml = zip.parts.get(relPart)?.toString('utf8') || '';
  const found = [];
  for (const m of relXml.matchAll(/<Relationship\b[^>]*>/g)) {
    const tag = m[0];
    const type = (tag.match(/\bType="([^"]*)"/) || [])[1] || '';
    if (!/\/notesSlide$/.test(type)) continue;
    const target = (tag.match(/\bTarget="([^"]*)"/) || [])[1] || '';
    const resolved = resolveRel(slidePart, target);
    const part = zip.parts.get(resolved);
    if (part) found.push(part.toString('utf8'));
  }
  return found.map(slideText).join(' ');
}

function drawFooter(slide, pptx, text, pageLabel, theme) {
  slide.addShape(pptx.ShapeType.rect, { x: MARGIN_X, y: 6.94, w: CONTENT_W, h: 0.012, fill: { color: theme.line }, line: { color: theme.line } });
  slide.addText(text, { x: MARGIN_X, y: FOOTER_Y, w: 8.8, h: 0.22, fontFace: FONT, fontSize: 9.5, color: theme.muted, margin: 0, valign: 'middle' });
  slide.addText(pageLabel, { x: 10.15, y: FOOTER_Y, w: 2.5, h: 0.22, fontFace: FONT, fontSize: 9.5, color: theme.muted, margin: 0, align: 'right', valign: 'middle' });
}
function addHeading(slide, pptx, text, spec, theme) {
  slide.addText(spec.eyebrow, { x: MARGIN_X, y: 0.38, w: 10.8, h: 0.26, fontFace: FONT, fontSize: 10.5, bold: true, color: theme.accent, charSpacing: 1.3, margin: 0 });
  const n = [...text].length;
  const fs = n <= 24 ? 27 : n <= 40 ? 24 : n <= 52 ? 22 : 20;
  slide.addText(text, { x: MARGIN_X, y: 0.68, w: CONTENT_W, h: 0.72, fontFace: HEAD_FONT, fontSize: fs, bold: true, color: theme.text, margin: 0, valign: 'top' });
  slide.addShape(pptx.ShapeType.rect, { x: MARGIN_X, y: 1.43, w: 0.72, h: 0.055, fill: { color: theme.accent }, line: { color: theme.accent } });
}
function addNotes(slide, notes) { if (notes) slide.addNotes(notes); }

export async function buildPptxDeck(rawSpec, { Pptx, agentName = '' } = {}) {
  if (typeof Pptx !== 'function') throw new OfficeError('PowerPoint 生成库接口不可用', 'office_dependency_missing');
  const cleanAgent = String(agentName || '').trim();
  const spec = normalizePptxSpec(rawSpec, { agentName: cleanAgent });
  const def = DEFS[spec.template];
  const t = THEMES[spec.theme];
  const pptx = new Pptx();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.author = spec.author || (cleanAgent ? `Stellar Lite · ${cleanAgent}` : 'Stellar Lite');
  pptx.company = 'Stellar Lite';
  pptx.subject = def.label + ' · 固定模板 v1';
  pptx.title = spec.title;
  pptx.lang = 'zh-CN';
  pptx.theme = { headFontFace: HEAD_FONT, bodyFontFace: FONT, lang: 'zh-CN' };

  const slidePlan = ['cover'];
  if (spec.agenda) slidePlan.push('agenda');
  spec.sections.forEach((s) => slidePlan.push(s.type));
  if (spec.closing) slidePlan.push('closing');
  const total = slidePlan.length;

  // 1) Cover
  const cover = pptx.addSlide();
  cover.background = { color: t.background };
  cover.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: 0.19, h: SLIDE_H, fill: { color: t.accent }, line: { color: t.accent } });
  cover.addText(spec.eyebrow, { x: 0.82, y: 0.85, w: 11.6, h: 0.34, fontFace: FONT, fontSize: 13, bold: true, color: t.accent, charSpacing: 1.5, margin: 0 });
  cover.addShape(pptx.ShapeType.rect, { x: 0.84, y: 1.36, w: 0.72, h: 0.07, fill: { color: t.accent }, line: { color: t.accent } });
  const titleLen = [...spec.title].length;
  const coverTitleSize = titleLen <= 28 ? 45 : titleLen <= 54 ? 40 : 34;
  cover.addText(spec.title, { x: 0.82, y: 1.78, w: 11.7, h: 2.38, fontFace: HEAD_FONT, fontSize: coverTitleSize, bold: true, color: t.text, margin: 0, valign: 'top', breakLine: false });
  if (spec.subtitle) cover.addText(spec.subtitle, { x: 0.84, y: 4.22, w: 11.55, h: 0.86, fontFace: FONT, fontSize: 18, color: t.muted, margin: 0, valign: 'top' });
  cover.addShape(pptx.ShapeType.rect, { x: 0.84, y: 5.2, w: 1.25, h: 0.05, fill: { color: t.accent }, line: { color: t.accent } });
  if (spec.details.length) {
    const cols = Math.min(3, spec.details.length);
    const cellW = Math.min(3.72, (11.7 - (cols - 1) * 0.25) / cols);
    spec.details.forEach((d, i) => {
      const cx = 0.84 + (i % cols) * (cellW + 0.25);
      const cy = 5.42 + Math.floor(i / cols) * 0.62;
      cover.addText(d.label, { x: cx, y: cy, w: cellW, h: 0.22, fontFace: FONT, fontSize: 9.5, bold: true, color: t.accent, charSpacing: 0.8, margin: 0 });
      cover.addText(d.value, { x: cx, y: cy + 0.22, w: cellW, h: 0.32, fontFace: FONT, fontSize: 12.5, color: t.text, margin: 0 });
    });
  }
  drawFooter(cover, pptx, spec.footer, '01 / ' + String(total).padStart(2, '0'), t);

  let page = 2;
  if (spec.agenda) {
    const slide = pptx.addSlide();
    slide.background = { color: t.background };
    addHeading(slide, pptx, '目录', spec, t);
    slide.addText('CONTENTS', { x: 9.85, y: 0.43, w: 2.8, h: 0.24, fontFace: FONT, fontSize: 9.5, bold: true, color: t.muted, align: 'right', charSpacing: 1.3, margin: 0 });
    const n = spec.sections.length;
    const twoCols = n > 6;
    const rowsPerCol = twoCols ? Math.ceil(n / 2) : n;
    const startY = 1.9;
    const bottom = 6.68;
    const gap = 0.055;
    const rowH = Math.min(0.76, (bottom - startY - gap * (rowsPerCol - 1)) / rowsPerCol);
    const colW = twoCols ? 5.62 : 11.6;
    const fontSize = twoCols ? 15.5 : 18.5;
    spec.sections.forEach((s, i) => {
      const cidx = twoCols ? Math.floor(i / rowsPerCol) : 0;
      const ridx = twoCols ? i % rowsPerCol : i;
      const x = (twoCols ? 0.78 : 1.02) + cidx * 6.03;
      const y = startY + ridx * (rowH + gap);
      slide.addText(String(i + 1).padStart(2, '0'), { x, y, w: 0.62, h: rowH, fontFace: HEAD_FONT, fontSize: twoCols ? 13 : 14, bold: true, color: t.accent, margin: 0, valign: 'middle' });
      slide.addText(s.heading, { x: x + 0.72, y, w: colW - 0.72, h: rowH, fontFace: FONT, fontSize, color: t.text, margin: 0, valign: 'middle' });
      slide.addShape(pptx.ShapeType.rect, { x: x, y: y + rowH + gap / 2, w: colW, h: 0.011, fill: { color: t.line }, line: { color: t.line } });
    });
    drawFooter(slide, pptx, spec.footer, String(page).padStart(2, '0') + ' / ' + String(total).padStart(2, '0'), t);
    page += 1;
  }

  spec.sections.forEach((s, si) => {
    const slide = pptx.addSlide();
    slide.background = { color: t.background };
    if (s.type === 'divider') {
      slide.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: 0.19, h: SLIDE_H, fill: { color: t.accent }, line: { color: t.accent } });
      slide.addText('SECTION  ' + String(si + 1).padStart(2, '0'), { x: 0.86, y: 0.78, w: 6.5, h: 0.3, fontFace: FONT, fontSize: 12, bold: true, color: t.accent, charSpacing: 1.8, margin: 0 });
      slide.addText(String(si + 1).padStart(2, '0'), { x: 0.82, y: 1.42, w: 4.6, h: 1.38, fontFace: HEAD_FONT, fontSize: 96, bold: true, color: t.accent, margin: 0 });
      slide.addShape(pptx.ShapeType.rect, { x: 0.88, y: 2.95, w: 1.6, h: 0.07, fill: { color: t.accent }, line: { color: t.accent } });
      const hlen = [...s.heading].length;
      slide.addText(s.heading, { x: 0.84, y: 3.2, w: 11.55, h: 1.6, fontFace: HEAD_FONT, fontSize: hlen <= 24 ? 38 : hlen <= 40 ? 32 : 28, bold: true, color: t.text, margin: 0, valign: 'top' });
      if (s.subtitle) slide.addText(s.subtitle, { x: 0.88, y: 4.95, w: 11.4, h: 0.9, fontFace: FONT, fontSize: 18, color: t.muted, margin: 0 });
      addNotes(slide, s.notes);
    } else if (s.type === 'bullets') {
      addHeading(slide, pptx, s.heading, spec, t);
      if (s.lead) slide.addText(s.lead, { x: MARGIN_X, y: 1.6, w: CONTENT_W, h: 0.42, fontFace: FONT, fontSize: 15.5, color: t.muted, margin: 0 });
      const lay = layoutBullets(s.bullets, s.lead);
      slide.addShape(pptx.ShapeType.rect, { x: 0.86, y: lay.yStart + 0.04, w: 0.04, h: lay.rowH * s.bullets.length + lay.gap * (s.bullets.length - 1) - 0.08, fill: { color: t.accent }, line: { color: t.accent } });
      s.bullets.forEach((b, i) => {
        const y = lay.yStart + i * (lay.rowH + lay.gap);
        slide.addText(b, { x: BULLET_X, y, w: BULLET_W, h: lay.rowH, fontFace: FONT, fontSize: lay.fontSize, color: t.text, margin: 0, valign: 'top' });
      });
      addNotes(slide, s.notes);
    } else if (s.type === 'table') {
      addHeading(slide, pptx, s.heading, spec, t);
      if (s.lead) slide.addText(s.lead, { x: MARGIN_X, y: 1.6, w: CONTENT_W, h: 0.42, fontFace: FONT, fontSize: 15, color: t.muted, margin: 0 });
      const lay = layoutTable(s.table, s.lead);
      const rows = [];
      rows.push(s.table.columns.map((col) => ({ text: col, options: { bold: true, color: t.headerText, fill: { color: t.header } } })));
      s.table.rows.forEach((r, ri) => rows.push(r.map((cell) => ({ text: cell, options: { color: t.text, fill: { color: ri % 2 ? t.tableStripe : t.surface } } }))));
      slide.addTable(rows, {
        x: MARGIN_X, y: s.lead ? 2.12 : 1.68, w: CONTENT_W, colW: lay.colW, rowH: lay.rowH,
        fontSize: lay.fontSize, fontFace: FONT, color: t.text, margin: 0.06, border: { type: 'solid', pt: 1, color: t.line },
        fill: { color: t.surface }, valign: 'middle', align: 'left', autoPage: false, bold: false,
      });
      addNotes(slide, s.notes);
    } else if (s.type === 'chart') {
      addHeading(slide, pptx, s.heading, spec, t);
      if (s.lead) slide.addText(s.lead, { x: MARGIN_X, y: 1.6, w: CONTENT_W, h: 0.42, fontFace: FONT, fontSize: 15, color: t.muted, margin: 0 });
      const data = s.chart.series.map((ser) => ({ name: ser.name, labels: s.chart.categories, values: ser.values }));
      const opts = {
        x: 0.72, y: s.lead ? 2.1 : 1.68, w: 11.9, h: s.lead ? 4.48 : 4.78,
        chartColors: t.chartColors, showTitle: false,
        showLegend: s.chart.series.length > 1 || s.chart.type === 'pie', legendPos: 'b', legendColor: t.muted, legendFontSize: 11,
        showValue: s.chart.type !== 'pie', showPercent: s.chart.type === 'pie', dataLabelColor: t.text, dataLabelFontSize: 10.5,
        catAxisLabelColor: t.muted, valAxisLabelColor: t.muted, catAxisLabelFontSize: 11, valAxisLabelFontSize: 11,
        catAxisLineColor: t.line, valAxisLineColor: t.line, fill: t.surface, border: { color: t.line, pt: 1 },
      };
      slide.addChart(pptx.ChartType[s.chart.type], data, opts);
      addNotes(slide, s.notes);
    } else if (s.type === 'image') {
      addHeading(slide, pptx, s.heading, spec, t);
      if (s.lead) slide.addText(s.lead, { x: MARGIN_X, y: 1.6, w: CONTENT_W, h: 0.42, fontFace: FONT, fontSize: 15, color: t.muted, margin: 0 });
      const img = s.image;
      const top = s.lead ? 2.15 : 1.7;
      const bottom = img.caption ? 6.3 : 6.64;
      const boxW = CONTENT_W; const boxH = bottom - top;
      const scale = Math.min(boxW / img.width, boxH / img.height);
      const w = img.width * scale; const h = img.height * scale;
      const x = MARGIN_X + (boxW - w) / 2; const y = top + (boxH - h) / 2;
      const alt = img.alt || img.caption || s.heading;
      slide.addImage({ data: img.mimeType + ';base64,' + img.data.toString('base64'), x, y, w, h, altText: alt });
      if (img.caption) slide.addText(img.caption, { x: MARGIN_X, y: 6.4, w: CONTENT_W, h: 0.28, fontFace: FONT, fontSize: 11.5, italic: true, color: t.muted, align: 'center', margin: 0 });
      addNotes(slide, s.notes);
    }
    drawFooter(slide, pptx, spec.footer, String(page).padStart(2, '0') + ' / ' + String(total).padStart(2, '0'), t);
    page += 1;
  });

  if (spec.closing) {
    const slide = pptx.addSlide();
    slide.background = { color: t.background };
    slide.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: 0.19, h: SLIDE_H, fill: { color: t.accent }, line: { color: t.accent } });
    slide.addText(spec.eyebrow, { x: 0.82, y: 0.85, w: 11.5, h: 0.32, fontFace: FONT, fontSize: 12, bold: true, color: t.accent, charSpacing: 1.5, margin: 0 });
    slide.addShape(pptx.ShapeType.rect, { x: 0.84, y: 1.35, w: 0.72, h: 0.07, fill: { color: t.accent }, line: { color: t.accent } });
    slide.addText(spec.closing.title, { x: 0.82, y: 2.3, w: 11.7, h: 1.35, fontFace: HEAD_FONT, fontSize: 42, bold: true, color: t.text, margin: 0 });
    if (spec.closing.subtitle) slide.addText(spec.closing.subtitle, { x: 0.84, y: 3.95, w: 11.4, h: 0.85, fontFace: FONT, fontSize: 19, color: t.muted, margin: 0 });
    addNotes(slide, spec.closing.notes);
    drawFooter(slide, pptx, spec.footer, String(page).padStart(2, '0') + ' / ' + String(total).padStart(2, '0'), t);
  }

  const bytes = Buffer.from(await pptx.write({ outputType: 'nodebuffer' }));
  const verify = verifyPptx(bytes, spec);
  const verification = {
    passed: true, template: spec.template, template_version: spec.template_version,
    checks: { package: true, reopened: true, visual_review: 'not_performed' },
    reopened: verify.reopened, package_validation: verify.validation,
    visual_review: 'not_performed', note: PPTX_VISUAL_REVIEW_WARNING,
  };
  const counts = verify.reopened;
  return {
    bytes, template: spec.template, template_version: spec.template_version, title: spec.title,
    filename: spec.outputName, mime_type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    library: { name: 'pptxgenjs', version: PPTX_LIBRARY_VERSION }, verification, warnings: [PPTX_VISUAL_REVIEW_WARNING],
    source_summary: 'PowerPoint ' + spec.template + ' v1：' + counts.slides_checked + ' 页；内容经 OOXML 回读核对，不代表外部事实已核实。',
    result: { slides: counts.slides_checked, bullet_slides: counts.bullet_slides, divider_slides: counts.section_divider_slides, table_slides: counts.table_slides, chart_slides: counts.chart_slides, image_slides: counts.image_slides, notes_checked: counts.notes_checked, theme: spec.theme, outputName: spec.outputName, basedOnArtifactId: spec.basedOnArtifactId || '' },
    _spec: spec,
  };
}

function verifyPptx(buffer, spec) {
  const { zip, validation } = inspectOfficePackage('pptx', buffer);
  const t = THEMES[spec.theme];
  const errors = [];
  let tableCellsChecked = 0;
  const slideEntries = [...zip.parts.keys()].map((name) => ({ name, m: name.match(/^ppt\/slides\/slide(\d+)\.xml$/) })).filter((x) => x.m).sort((a, b) => Number(a.m[1]) - Number(b.m[1]));
  const expectedSlides = 1 + (spec.agenda ? 1 : 0) + spec.sections.length + (spec.closing ? 1 : 0);
  if (slideEntries.length !== expectedSlides) errors.push('幻灯片数量不符：期望 ' + expectedSlides + '，实际 ' + slideEntries.length);
  const pres = zip.parts.get('ppt/presentation.xml')?.toString('utf8') || '';
  const sz = pres.match(/<p:sldSz\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/) || pres.match(/<p:sldSz\b[^>]*\bcy="(\d+)"[^>]*\bcx="(\d+)"/);
  const cx = sz ? Number(sz[1]) : 0; const cy = sz ? Number(sz[2]) : 0;
  const is16x9 = cx > 0 && cy > 0 && cx * 9 === cy * 16;
  if (!is16x9) errors.push('不是 16:9 宽屏固定版式');
  const texts = slideEntries.map((e) => slideText(zip.parts.get(e.name).toString('utf8')));
  const total = expectedSlides;
  let checkedCount = 0;
  const expectText = (slideIdx, value, label) => {
    if (value === undefined || value === null || value === '') return;
    if (!texts[slideIdx] || !texts[slideIdx].includes(normalizeWs(value))) errors.push((label || '幻灯片') + '缺少文本：' + normalizeWs(value).slice(0, 56));
  };
  const checkFooter = (slideIdx) => {
    if (!texts[slideIdx].includes(normalizeWs(spec.footer))) errors.push('第 ' + (slideIdx + 1) + ' 页页脚文本不符');
    if (!texts[slideIdx].includes((String(slideIdx + 1).padStart(2, '0') + ' / ' + String(total).padStart(2, '0')))) errors.push('第 ' + (slideIdx + 1) + ' 页页码不符');
    checkedCount += 1;
  };
  let idx = 0;
  expectText(0, spec.title, '封面'); expectText(0, spec.eyebrow, '封面');
  if (spec.subtitle) expectText(0, spec.subtitle, '封面');
  for (const d of spec.details) { expectText(0, d.label, '封面'); expectText(0, d.value, '封面'); }
  checkFooter(0);
  idx = 1;
  if (spec.agenda) {
    expectText(idx, '目录', '目录页');
    for (const s of spec.sections) expectText(idx, s.heading, '目录页');
    checkFooter(idx); idx += 1;
  }
  const sectionIdxByType = { divider: [], bullets: [], table: [], chart: [], image: [] };
  for (const s of spec.sections) {
    sectionIdxByType[s.type].push(idx);
    expectText(idx, s.heading, '章节页');
    if (s.type === 'divider') { if (s.subtitle) expectText(idx, s.subtitle, '章节页'); }
    else if (s.type === 'bullets') {
      if (s.lead) expectText(idx, s.lead, '要点页');
      for (const b of s.bullets) expectText(idx, b, '要点页');
    } else if (s.type === 'table') {
      if (s.lead) expectText(idx, s.lead, '表格页');
      const tables = tableMatrixFromXml(zip.parts.get(slideEntries[idx].name).toString('utf8'));
      const exp = [s.table.columns, ...s.table.rows].map((r) => r.map((c) => normalizeWs(c)));
      if (tables.length !== 1) errors.push('第 ' + (idx + 1) + ' 页表格数量不符');
      else {
        const act = tables[0];
        if (act.length !== exp.length) errors.push('第 ' + (idx + 1) + ' 页表格行数不符');
        for (let ri = 0; ri < Math.min(act.length, exp.length); ri += 1) {
          if (act[ri].length !== exp[ri].length) { errors.push('第 ' + (idx + 1) + ' 页表格列数不符'); continue; }
          for (let ci = 0; ci < exp[ri].length; ci += 1) {
            tableCellsChecked += 1;
            if (act[ri][ci] !== exp[ri][ci]) errors.push('第 ' + (idx + 1) + ' 页表格 (' + (ri + 1) + ',' + (ci + 1) + ') 文本不符');
          }
        }
      }
    } else if (s.type === 'chart') {
      if (s.lead) expectText(idx, s.lead, '图表页');
    } else if (s.type === 'image') {
      if (s.lead) expectText(idx, s.lead, '图片页');
      if (s.image.caption) expectText(idx, s.image.caption, '图片页');
    }
    checkFooter(idx);
    idx += 1;
  }
  if (spec.closing) {
    expectText(idx, spec.closing.title, '结束页');
    if (spec.closing.subtitle) expectText(idx, spec.closing.subtitle, '结束页');
    checkFooter(idx);
  }
  // Native tables/cells checked above are declared before loop due to lexical placement.
  // Chart parts are only pptxgenjs-generated native charts whose embedded workbooks passed strict XLSX validation.
  const chartNames = [...zip.parts.keys()].filter((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n)).sort((a, b) => Number(a.match(/chart(\d+)/)[1]) - Number(b.match(/chart(\d+)/)[1]));
  const chartSections = spec.sections.filter((s) => s.type === 'chart');
  if (chartNames.length !== chartSections.length) errors.push('图表部件数量不符');
  if (validation.chart_data_workbooks !== chartSections.length) errors.push('图表嵌入数据表数量不符');
  let chartSeriesChecked = 0; let chartPointsChecked = 0;
  chartSections.forEach((s, ci) => {
    const xml = chartNames[ci] ? zip.parts.get(chartNames[ci]).toString('utf8') : '';
    const tag = s.chart.type === 'bar' ? 'barChart' : s.chart.type === 'line' ? 'lineChart' : 'pieChart';
    if (!xml.includes('<' + 'c:' + tag)) errors.push('第 ' + (sectionIdxByType.chart[ci] + 1) + ' 页图表类型不符');
    const serBlocks = [...xml.matchAll(/<c:ser(?=[\s>])[^>]*>([\s\S]*?)<\/c:ser>/g)].map((m) => m[1]);
    if (serBlocks.length !== s.chart.series.length) errors.push('第 ' + (sectionIdxByType.chart[ci] + 1) + ' 页图表系列数量不符');
    for (let si = 0; si < Math.min(serBlocks.length, s.chart.series.length); si += 1) {
      chartSeriesChecked += 1;
      const valBlock = (serBlocks[si].match(/<c:val(?=[\s>])[^>]*>([\s\S]*?)<\/c:val>/) || [])[1] || '';
      const nums = [...valBlock.matchAll(/<c:v>([^<]+)<\/c:v>/g)].map((m) => Number(m[1]));
      const exp = s.chart.series[si].values;
      if (nums.length !== exp.length || nums.some((n, vi) => Math.abs(n - exp[vi]) > 1e-9)) errors.push('第 ' + (sectionIdxByType.chart[ci] + 1) + ' 页第 ' + (si + 1) + ' 组图表数据不符');
      else chartPointsChecked += exp.length;
    }
  });
  // Images and alt text
  const imageSections = spec.sections.filter((s) => s.type === 'image');
  const mediaEntries = [...zip.parts.keys()].filter((n) => /^ppt\/media\/[^/]+$/i.test(n));
  if (mediaEntries.length !== imageSections.length) errors.push('嵌入式图片数量不符');
  let imageAltChecked = 0;
  imageSections.forEach((s, ii) => {
    const xml = zip.parts.get(slideEntries[sectionIdxByType.image[ii]].name).toString('utf8');
    const pics = [...xml.matchAll(/<p:pic(?=[\s>])[^>]*>([\s\S]*?)<\/p:pic>/g)];
    if (pics.length !== 1) { errors.push('图片页的图片数量不符'); return; }
    const tag = (pics[0][1].match(/<p:cNvPr\b[^>]*>/) || [])[0] || '';
    const alt = tag.match(/\bdescr="([^"]*)"/);
    const actual = alt ? xmlUnescape(alt[1]) : '';
    const expected = s.image.alt || s.image.caption || s.heading;
    if (actual !== expected) errors.push('第 ' + (sectionIdxByType.image[ii] + 1) + ' 页图片替代文字不符'); else imageAltChecked += 1;
  });
  // Speaker notes: map each slide relationship to ppt/notesSlides/*.xml and require exact provided notes.
  let notesChecked = 0;
  const expectedNoteCount = spec.sections.filter((s) => s.notes).length + (spec.closing && spec.closing.notes ? 1 : 0);
  const contentStart = 2 + (spec.agenda ? 1 : 0);
  for (let si = 0; si < slideEntries.length; si += 1) {
    const slideNo = si + 1;
    let expectedNotes = '';
    if (slideNo >= contentStart && slideNo < contentStart + spec.sections.length) expectedNotes = spec.sections[slideNo - contentStart].notes || '';
    else if (spec.closing && slideNo === expectedSlides) expectedNotes = spec.closing.notes || '';
    if (expectedNotes) {
      const ntext = notesForSlide(zip, slideEntries[si].name);
      if (!ntext.includes(normalizeWs(expectedNotes))) errors.push('第 ' + slideNo + ' 页备注缺失或不符'); else notesChecked += 1;
    }
  }
  if (notesChecked !== expectedNoteCount) errors.push('备注页计数不符');
  const slide1xml = slideEntries[0] ? zip.parts.get(slideEntries[0].name).toString('utf8') : '';
  const themeChecked = new RegExp('srgbClr val="' + t.background + '"', 'i').test(slide1xml);
  if (!themeChecked) errors.push('模板主题背景写入后回读不符');
  if (errors.length) throw new OfficeError('PPTX 回读校验失败：' + errors.slice(0, 5).join('；'), 'office_pptx_readback_failed');
  return {
    validation,
    reopened: {
      passed: true, method: 'zip-unpack+ooxml-readback', slides_checked: slideEntries.length,
      title_slides: 1, agenda_slides: spec.agenda ? 1 : 0,
      section_divider_slides: sectionIdxByType.divider.length, bullet_slides: sectionIdxByType.bullets.length,
      table_slides: sectionIdxByType.table.length, chart_slides: sectionIdxByType.chart.length,
      image_slides: sectionIdxByType.image.length, closing_slides: spec.closing ? 1 : 0,
      page_numbers_checked: checkedCount, notes_checked: notesChecked,
      charts_checked: chartNames.length, chart_series_checked: chartSeriesChecked, chart_points_checked: chartPointsChecked,
      tables_checked: sectionIdxByType.table.length, table_cells_checked: tableCellsChecked,
      images_checked: imageSections.length, image_alt_texts_checked: imageAltChecked,
      slide_size_16_9: is16x9, slide_width_emu: cx, slide_height_emu: cy, theme_checked: themeChecked,
    },
  };
}

export { OfficeError };
