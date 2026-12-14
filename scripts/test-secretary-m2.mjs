import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ArtifactStore } from '../core/artifacts/store.js';
import {
  createOfficeTool, OFFICE_TOOL_SPEC, loadDocxLibrary, loadPptxLibrary,
} from '../tools/office/index.js';
import {
  validateDocxPackage, validatePptxPackage, inspectOfficePackage, readOfficeZip,
} from '../tools/office/document-package.js';
import { ExecutionGovernor } from '../core/security/execution-governor.js';
import { ToolRegistry } from '../tools/registry.js';
import { createQqTool } from '../tools/qq/index.js';

// 仅测试用的最小 PNG（1×1，透明），不读取外部文件。
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

function simpleXlsx(title) {
  return {
    template: 'comparison_matrix', templateVersion: 1, title,
    columns: [{ key: 'name', label: '名称', width: 22 }, { key: 'score', label: '评分', width: 12 }],
    rows: [{ name: '甲', score: 12.5 }, { name: '乙', score: 8 }],
  };
}
function wordSpec(template, title) {
  const themes = { report: 'navy', minutes: 'teal', memo: 'burgundy' };
  return {
    template, templateVersion: 1, title, subtitle: 'M2 Word 固定模板回读样件', theme: themes[template],
    header: '内部资料 · M2 回读', footer: 'Stellar Lite · 自动校验样件',
    details: [{ label: '作者', value: 'Cetus' }, { label: '日期', value: '2026-12-14' }],
    summary: ['第一项结论：模板可用。', '第二项摘要：只验证结构，不代表视觉验收。'],
    sections: [
      { heading: '背景与目标', paragraphs: ['这是第一段正文，包含标点。', '特殊字符 <tag> & "quoted" 必须原样保留。'], bullets: ['首个要点', '第二个要点'] },
      { heading: '数据与证据', paragraphs: ['=SUM(A1:A2) 仅作为普通文字保存。'], table: { columns: ['指标', '结果', '说明'], rows: [['覆盖', '84%', '静态回读'], ['页面', '3', '三种固定模板']] }, image: { dataUrl: PNG, alt: '图片替代文本', caption: '图 1 · 最小样图', widthPx: 240 } },
      { heading: '下一步', paragraphs: ['继续回归测试。'], pageBreakBefore: true },
    ],
    sources: ['https://example.org/spec', { label: '官方文档', url: 'https://example.org/docs' }],
    outputName: 'M2-' + template + '-v1.docx',
  };
}
function pptxSpec(template, title, full = true) {
  if (!full) {
    return {
      template, templateVersion: 1, title, agenda: false, closing: false,
      sections: [{ kind: 'bullets', heading: '最小样稿', bullets: ['固定模板可生成', '回读校验通过'] }],
      outputName: 'M2-' + template + '-minimal.pptx',
    };
  }
  const themes = { briefing: 'midnight', review: 'paper', status_update: 'forest' };
  return {
    template, templateVersion: 1, title, subtitle: '固定版式与原生图表结构验收', theme: themes[template],
    author: 'Cetus', footer: '内部资料 · M2 演示稿', eyebrow: 'SECRETARY CAPABILITY M2',
    details: [{ label: '周期', value: '2026 Q4' }, { label: '范围', value: '固定模板样件' }],
    agenda: true,
    sections: [
      { kind: 'divider', heading: '第一部分 · 背景与目标', subtitle: '从问题到结果', notes: '讲者备注：先说明目标与范围。' },
      { kind: 'bullets', heading: '核心结论', lead: '三句话看懂本次汇报', bullets: ['覆盖多种固定页面', '数据图表使用原生结构', '所有成品回读核验'], notes: '逐条说明三个结论。' },
      { kind: 'table', heading: '关键指标对照', lead: '单位：万元', table: { columns: ['指标', '本期', '上期'], rows: [['收入', '120', '102'], ['续费', '85%', '83%'], ['交付', '92%', '88%']] }, notes: '逐行解释数据差异。' },
      { kind: 'divider', heading: '第二部分 · 结构与趋势', subtitle: '可视化与行动', notes: '讲者备注：进入图表部分。' },
      { kind: 'chart', heading: '增长趋势', lead: '单位：万元', chart: { type: 'bar', categories: ['一月', '二月', '三月'], series: [{ name: '本期', values: [10, 20, 30] }, { name: '上期', values: [8, 18, 25] }] }, notes: '说明两组系列的增长差异。' },
      { kind: 'chart', heading: '留存走势', lead: '按周观察', chart: { type: 'line', categories: ['第一周', '第二周', '第三周'], series: [{ name: '留存率', values: [0.82, 0.79, 0.81] }] }, notes: '解释留存率的波动。' },
      { kind: 'chart', heading: '收入结构', lead: '占比示意', chart: { type: 'pie', categories: ['订阅', '服务', '其他'], series: [{ name: '占比', values: [60, 30, 10] }] }, notes: '说明各收入来源占比。' },
      { kind: 'image', heading: '产品示意', lead: '内联图片与替代文字', image: { dataUrl: PNG, alt: '产品界面替代文字', caption: '图 1 · 示例画面' }, notes: '提示听众关注图片说明。' },
    ],
    closing: { title: '讨论与下一步', subtitle: '把结论落到行动', notes: '请确认负责人与截止时间。' },
    outputName: 'M2-' + template + '-full.pptx',
  };
}
function minimalPptx(template, title) { return pptxSpec(template, title, false); }
async function rejection(fn) {
  let caught = null;
  try { await fn(); } catch (err) { caught = err; }
  assert.ok(caught, '预期应当被拒绝，但没有抛错');
  return caught;
}
async function expectCode(fn, code, pattern) {
  const err = await rejection(fn);
  assert.equal(err.code, code, '错误码不符：' + (err.message || err));
  if (pattern) assert.match(err.message, pattern);
  return err;
}
function auditRows(governor) {
  if (!fs.existsSync(governor.auditFile)) return [];
  return fs.readFileSync(governor.auditFile, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}
function m2Cfg(app, overrides = {}) {
  const base = app.getConfig();
  return {
    ...base, ...overrides, ownerQQ: '910001', selfName: 'Cetus',
    snowluma: { ...(base.snowluma || {}), enabled: true, ...(overrides.snowluma || {}) },
    tools: { ...(base.tools || {}), enabled: { ...(base.tools?.enabled || {}), office: true }, ...(overrides.tools || {}) },
    governance: { ...(base.governance || {}), autonomyDailyOfficeCreates: 2, ...(overrides.governance || {}) },
  };
}
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
async function totalVersions(store) {
  return (await store.list()).reduce((n, a) => n + a.versions.length, 0);
}

// 测试专用的标准 ZIP 写入器（仅 stored），可精确重构被篡改的 OOXML 条目；不参与生产路径。
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) { let c = i; for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); t[i] = c >>> 0; }
  return t;
})();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function makeZip(parts) {
  const locals = []; const centrals = []; let offset = 0;
  for (const [name, value] of parts) {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
    const nb = Buffer.from(name, 'utf8'); const crc = crc32(data);
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(20, 4); l.writeUInt16LE(0x0800, 6); l.writeUInt16LE(0, 8);
    l.writeUInt32LE(0, 10); l.writeUInt32LE(0, 14); l.writeUInt32LE(crc, 14); l.writeUInt32LE(data.length, 18); l.writeUInt32LE(data.length, 22);
    l.writeUInt16LE(nb.length, 26); l.writeUInt16LE(0, 28);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(0, 10);
    c.writeUInt32LE(0, 12); c.writeUInt32LE(0, 16); c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(nb.length, 28); c.writeUInt16LE(0, 30); c.writeUInt16LE(0, 32); c.writeUInt16LE(0, 34); c.writeUInt16LE(0, 36); c.writeUInt32LE(0, 38); c.writeUInt32LE(offset, 42);
    locals.push(l, nb, data); centrals.push(c, nb); offset += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(centrals); const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(0, 4); e.writeUInt16LE(0, 6); e.writeUInt16LE(centrals.length / 2, 8); e.writeUInt16LE(centrals.length / 2, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(offset, 16); e.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, e]);
}
function partsOf(kind, bytes) { return new Map([...readOfficeZip(kind, bytes).parts].map(([k, v]) => [k, Buffer.from(v)])); }
function editPart(parts, name, fn) { const before = parts.get(name).toString('utf8'); const after = fn(before); assert.notEqual(after, before, '测试篡改应确实改变部件：' + name); parts.set(name, Buffer.from(after, 'utf8')); }
function externalRels() { return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdEvil" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://evil.example/payload" TargetMode="External"/></Relationships>'; }

export async function runSecretaryM2Tests({ testCase, app, tmpRoot, srv }) {
  const noon = new Date(2026, 11, 14, 12, 0, 0, 0).getTime();
  assert.equal(typeof (await loadDocxLibrary()).Document, 'function');
  assert.equal(typeof (await loadPptxLibrary()), 'function');

  await testCase('Test 96: M2 Word — 三种固定模板真 DOCX、图文表/页眉页脚回读、旧版不可变、非法输入与缺依赖隔离', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'm2-96-'));
    try {
      const store = new ArtifactStore({ root: path.join(dir, 'artifacts') });
      const office = createOfficeTool({ artifacts: store });
      assert.deepEqual((await office({ action: 'templates' })).templates.map((t) => t.id), ['comparison_matrix', 'report', 'minutes', 'memo', 'briefing', 'review', 'status_update']);
      const made = {};
      for (const template of ['report', 'minutes', 'memo']) {
        const r = await office({ action: 'create', spec: wordSpec(template, 'M2测评报告-' + template), workItemId: 'work_m2_word', runId: 'run_m2_word' });
        made[template] = r;
        assert.equal(r.ok, true); assert.equal(r.action, 'create');
        assert.equal(r.template, template); assert.equal(r.template_version, 1);
        assert.equal(r.filename, 'M2-' + template + '-v1.docx');
        assert.equal(r.mimeType, DOCX_MIME); assert.equal(r.mime_type, DOCX_MIME);
        assert.equal(r.version, 1); assert.equal(r.parent_version, null);
        assert.equal(r.bytes > 5000, true, '真实 DOCX 不应为空壳：' + r.bytes);
        assert.equal(r.bytes, (await store.readForDownload(r.artifactId, 1)).bytes.length);
        assert.deepEqual(r.library, { name: 'docx', version: '9.16.2' });
        assert.equal(r.verification.passed, true);
        assert.deepEqual(r.verification.checks, { package: true, reopened: true, visual_review: 'not_performed' });
        assert.equal(r.verification.visual_review, 'not_performed');
        assert.match(r.verification.note || '', /视觉|Word|WPS|尚未/);
        assert.ok(Array.isArray(r.warnings) && r.warnings.some((w) => /Word|WPS|视觉|验收/.test(w)));
        const rv = r.verification.reopened;
        assert.equal(rv.passed, true); assert.equal(rv.method, 'zip-unpack+ooxml-readback');
        assert.ok(rv.text_fragments_expected > 10); assert.ok(rv.paragraphs_seen > 5);
        assert.equal(rv.tables_checked, 2, '封面的详情表与正文表都必须回读核对'); assert.equal(rv.table_cells_checked, 15);
        assert.equal(rv.images_checked, 1); assert.equal(rv.image_alt_texts_checked, 1);
        assert.equal(rv.header_checked, true); assert.equal(rv.footer_page_fields_checked, true); assert.ok(rv.page_fields >= 2);
        assert.ok(rv.page_breaks >= 1); assert.equal(rv.sources_checked >= 2, true);
        const detail = await store.get(r.artifactId);
        assert.equal(detail.artifact.template, template); assert.equal(detail.artifact.mime_type, DOCX_MIME);
        assert.equal(detail.artifact.work_item_id, 'work_m2_word'); assert.equal(detail.artifact.run_id, 'run_m2_word');
        const bytes = (await store.readForDownload(r.artifactId, 1)).bytes;
        assert.equal(sha256(bytes), r.sha256);
        assert.equal(JSON.stringify(r).includes(store.root), false);
        assert.equal(validateDocxPackage(bytes).passed, true);
        const zip = readOfficeZip('docx', bytes);
        assert.ok(zip.parts.has('word/document.xml'));
        assert.ok(zip.parts.has('word/styles.xml'));
        assert.ok([...zip.parts.keys()].some((k) => /^word\/media\/image\d+\.png$/.test(k)), '应包含内联图片部件');
        assert.ok([...zip.parts.keys()].some((k) => /^word\/header\d+\.xml$/.test(k)), '应包含页眉部件');
        const footerXml = [...zip.parts.entries()].filter(([k]) => /^word\/footer\d+\.xml$/.test(k)).map(([, v]) => v.toString('utf8')).join('\n');
        assert.match(footerXml, /NUMPAGES/); assert.match(footerXml, /PAGE/);
        const documentXml = zip.parts.get('word/document.xml').toString('utf8');
        assert.ok(documentXml.includes('特殊字符 &lt;tag&gt; &amp; &quot;quoted&quot; 必须原样保留。'));
        assert.ok(documentXml.includes('=SUM(A1:A2) 仅作为普通文字保存。'));
        assert.ok(documentXml.includes('图片替代文本'));
        assert.equal(documentXml.includes('macroEnabled'), false);
      }
      assert.equal((await store.list()).length, 3);

      const second = await office({ action: 'create', spec: { ...wordSpec('report', 'M2报告第二版'), basedOnArtifactId: made.report.artifactId, outputName: 'M2-report-v2.docx' } });
      assert.equal(second.artifactId, made.report.artifactId); assert.equal(second.version, 2); assert.equal(second.parent_version, 1);
      assert.notEqual(second.sha256, made.report.sha256);
      assert.equal((await store.list()).length, 3);
      assert.equal(Buffer.compare((await store.readForDownload(made.report.artifactId, 1)).bytes, (await store.readForDownload(made.report.artifactId, 1)).bytes), 0);
      assert.equal(sha256((await store.readForDownload(made.report.artifactId, 1)).bytes), made.report.sha256, 'v1 原件字节与摘要必须保持不变');
      assert.equal((await store.get(made.report.artifactId)).versions.length, 2);

      const base = wordSpec('memo', '非法输入基线');
      const invalid = [
        [{ ...base, title: '' }, 'office_invalid_spec'],
        [{ ...base, templateVersion: 2 }, 'office_template_unsupported'],
        [{ ...base, template: 'not-a-template' }, 'office_template_unsupported'],
        [{ ...base, sections: [] }, 'office_invalid_spec'],
        [{ ...base, sections: [{ heading: '没有任何正文', paragraphs: [], bullets: [] }] }, 'office_invalid_spec'],
        [{ ...base, sections: [{ heading: '表格列数不齐', paragraphs: ['正文'], table: { columns: ['A', 'B'], rows: [['只有一列']] } }] }, 'office_invalid_spec'],
        [{ ...base, sections: [{ heading: '图片路径越界', paragraphs: ['正文'], image: { path: 'C:/Windows/secret.png' } }] }, 'office_invalid_spec'],
        [{ ...base, sections: [{ heading: '图片外链', paragraphs: ['正文'], image: { url: 'https://evil.example/a.png' } }] }, 'office_invalid_spec'],
        [{ ...base, sections: [{ heading: '坏图片载荷', paragraphs: ['正文'], image: { dataUrl: 'data:image/png;base64,QUJD' } }] }, 'office_invalid_spec'],
        [{ ...base, sources: [{ label: '恶意协议', url: 'javascript:alert(1)' }] }, 'office_invalid_spec'],
        [{ ...base, sections: Array.from({ length: 13 }, (_, i) => ({ heading: '节' + i, paragraphs: ['正文'] })) }, 'office_invalid_spec'],
      ];
      for (const [bad, code] of invalid) await expectCode(() => office({ action: 'create', spec: bad }), code);
      for (const badName of ['../escape.docx', 'C:\\Windows\\escape.docx', 'wrong-extension.pptx']) {
        await expectCode(() => office({ action: 'create', spec: { ...base, outputName: badName } }), 'invalid_filename');
      }
      assert.equal(fs.existsSync(path.join(dir, 'escape.docx')), false);
      assert.equal(fs.existsSync(path.join(tmpRoot, 'escape.docx')), false);
      assert.equal(await totalVersions(store), 4, '非法输入不能新增产物或版本');

      const missingDocx = createOfficeTool({ artifacts: store, loadDocx: async () => { throw new Error('Cannot find package docx'); } });
      const missing = await expectCode(() => missingDocx({ action: 'create', spec: wordSpec('report', '缺 Word 依赖') }), 'office_dependency_missing');
      assert.match(missing.message, /docx@9\.16\.2/); assert.match(missing.message, /不影响其他/);
      await expectCode(() => missingDocx({ action: 'create', spec: { ...wordSpec('report', '输入错误先于加载'), title: '' } }), 'office_invalid_spec');
      assert.equal((await missingDocx({ action: 'templates' })).templates.length, 7);
      const stillExcel = await missingDocx({ action: 'create', spec: simpleXlsx('Word 缺包时 Excel 仍可用') });
      assert.equal(stillExcel.ok, true); assert.equal(stillExcel.template, 'comparison_matrix');
      const missingPpt = createOfficeTool({ artifacts: store, loadPptx: async () => { throw new Error('Cannot find package pptxgenjs'); } });
      const missingP2 = await expectCode(() => missingPpt({ action: 'create', spec: minimalPptx('briefing', '缺 PPT 依赖') }), 'office_dependency_missing');
      assert.match(missingP2.message, /pptxgenjs@4\.0\.1/); assert.match(missingP2.message, /不影响其他/);
      await expectCode(() => missingPpt({ action: 'create', spec: { ...minimalPptx('briefing', '坏输入'), sections: [] } }), 'office_invalid_spec');
      const stillExcel2 = await missingPpt({ action: 'create', spec: simpleXlsx('PPT 缺包时 Excel 仍可用') });
      assert.equal(stillExcel2.ok, true);
      assert.equal(await totalVersions(store), 6);
    } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });

  await testCase('Test 97: M2 PowerPoint — 三套 16:9 固定模板、原生图表/表格/图片/备注/页码回读、版面限流与版本不变', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'm2-97-'));
    try {
      const store = new ArtifactStore({ root: path.join(dir, 'artifacts') });
      const office = createOfficeTool({ artifacts: store });
      const made = {};
      for (const template of ['briefing', 'review', 'status_update']) {
        const r = await office({ action: 'create', spec: pptxSpec(template, 'M2汇报-' + template) });
        made[template] = r;
        assert.equal(r.ok, true); assert.equal(r.template, template); assert.equal(r.template_version, 1);
        assert.equal(r.filename, 'M2-' + template + '-full.pptx'); assert.equal(r.mimeType, PPTX_MIME);
        assert.equal(r.bytes > 100000, true, '含图表与图片的真实演示稿通常应大于 100KB：' + r.bytes);
        assert.deepEqual(r.library, { name: 'pptxgenjs', version: '4.0.1' });
        assert.equal(r.verification.passed, true);
        assert.deepEqual(r.verification.checks, { package: true, reopened: true, visual_review: 'not_performed' });
        assert.equal(r.verification.visual_review, 'not_performed');
        assert.ok(Array.isArray(r.warnings) && r.warnings.some((w) => /PowerPoint|WPS|视觉|验收/.test(w)));
        const rv = r.verification.reopened;
        assert.equal(rv.passed, true); assert.equal(rv.method, 'zip-unpack+ooxml-readback');
        assert.equal(rv.slides_checked, 11); assert.equal(rv.title_slides, 1); assert.equal(rv.agenda_slides, 1);
        assert.equal(rv.section_divider_slides, 2); assert.equal(rv.bullet_slides, 1); assert.equal(rv.table_slides, 1);
        assert.equal(rv.chart_slides, 3); assert.equal(rv.image_slides, 1); assert.equal(rv.closing_slides, 1);
        assert.equal(rv.page_numbers_checked, 11); assert.equal(rv.notes_checked, 9);
        assert.equal(rv.charts_checked, 3); assert.equal(rv.chart_series_checked, 4); assert.equal(rv.chart_points_checked, 12);
        assert.equal(rv.tables_checked, 1); assert.equal(rv.table_cells_checked, 12);
        assert.equal(rv.images_checked, 1); assert.equal(rv.image_alt_texts_checked, 1);
        assert.equal(rv.slide_size_16_9, true); assert.equal(rv.slide_width_emu, 12192000); assert.equal(rv.slide_height_emu, 6858000);
        assert.equal(rv.theme_checked, true);
        const bytes = (await store.readForDownload(r.artifactId, 1)).bytes;
        assert.equal(sha256(bytes), r.sha256); assert.equal(bytes.length, r.bytes);
        assert.equal(JSON.stringify(r).includes(store.root), false);
        const validation = validatePptxPackage(bytes);
        assert.equal(validation.passed, true); assert.ok(validation.chart_data_workbooks >= 1);
        const zip = inspectOfficePackage('pptx', bytes).zip;
        assert.ok(zip.parts.has('ppt/presentation.xml')); assert.ok(zip.parts.has('ppt/slides/slide11.xml'));
        assert.equal([...zip.parts.keys()].filter((k) => /^ppt\/charts\/chart\d+\.xml$/.test(k)).length, 3);
        assert.equal([...zip.parts.keys()].filter((k) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(k)).length, 11, 'pptxgenjs 为全部 11 页建备注部件，其中 9 页带指定内容');
        assert.equal([...zip.parts.keys()].filter((k) => /^ppt\/media\/image/.test(k)).length, 1);
        assert.ok([...zip.parts.keys()].some((k) => /^ppt\/embeddings\/Microsoft_Excel_Worksheet\d+\.xlsx$/.test(k)));
        const slide1 = zip.parts.get('ppt/slides/slide1.xml').toString('utf8');
        assert.ok(slide1.includes('M2汇报-' + template));
        const notes = [...zip.parts.entries()].filter(([k]) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(k)).map(([, v]) => v.toString('utf8')).join('\n');
        assert.ok(notes.includes('请确认负责人与截止时间。'));
      }
      assert.equal((await store.list()).length, 3);

      const second = await office({ action: 'create', spec: { ...pptxSpec('briefing', 'M2汇报第二版'), basedOnArtifactId: made.briefing.artifactId, outputName: 'M2-briefing-v2.pptx' } });
      assert.equal(second.artifactId, made.briefing.artifactId); assert.equal(second.version, 2); assert.equal(second.parent_version, 1);
      assert.notEqual(second.sha256, made.briefing.sha256);
      assert.equal((await store.get(made.briefing.artifactId)).versions.length, 2);
      const oldPpt = (await store.readForDownload(made.briefing.artifactId, 1)).bytes;
      assert.equal(sha256(oldPpt), made.briefing.sha256, 'v1 原件必须保持字节不变'); assert.equal(validatePptxPackage(oldPpt).passed, true);
      assert.equal((await store.list()).length, 3);

      const base = pptxSpec('briefing', '非法 PPT 基线');
      const invalid = [
        [{ ...base, template: 'unknown' }, 'office_template_unsupported'],
        [{ format: 'pptx', title: '缺模板' }, 'office_template_unsupported'],
        [{ ...base, templateVersion: 2 }, 'office_template_unsupported'],
        [{ ...base, sections: [] }, 'office_invalid_spec'],
        [{ ...base, sections: [{ kind: 'bullets', heading: '空要点', bullets: [] }] }, 'office_invalid_spec'],
        [{ ...base, sections: [{ kind: 'bullets', heading: '七条要点', bullets: ['一', '二', '三', '四', '五', '六', '七'] }] }, 'office_invalid_spec'],
        [{ ...base, sections: [{ kind: 'bullets', heading: '超长要点', bullets: ['字'.repeat(121)] }] }, 'office_invalid_spec'],
        [{ ...base, sections: [{ kind: 'chart', heading: '坏类别', chart: { type: 'bar', categories: ['只有一个'], series: [{ name: 'A', values: [1] }] } }] }, 'office_invalid_spec'],
        [{ ...base, sections: [{ kind: 'chart', heading: '数值不齐', chart: { type: 'line', categories: ['一', '二'], series: [{ name: 'A', values: [1] }] } }] }, 'office_invalid_spec'],
        [{ ...base, sections: [{ kind: 'chart', heading: '负数饼图', chart: { type: 'pie', categories: ['一', '二'], series: [{ name: 'A', values: [-1, 2] }] } }] }, 'office_invalid_spec'],
        [{ ...base, sections: [{ kind: 'table', heading: '列数超限', table: { columns: ['1', '2', '3', '4', '5', '6'], rows: ['a', 'b', 'c', 'd', 'e', 'f'] } }] }, 'office_invalid_spec'],
        [{ ...base, sections: [{ kind: 'image', heading: '路径图', image: { path: 'C:/secret.png' } }] }, 'office_invalid_spec'],
        [{ ...base, sections: [{ kind: 'image', heading: '外链图', image: { url: 'https://evil.example/a.png' } }] }, 'office_invalid_spec'],
        [{ ...base, sections: [{ kind: 'image', heading: '固定版式不接受自有像素宽', image: { dataUrl: PNG, widthPx: 300 } }] }, 'office_invalid_spec'],
      ];
      for (const [bad, code] of invalid) await expectCode(() => office({ action: 'create', spec: bad }), code);
      const tooManyBullets = { ...base, sections: [{ kind: 'bullets', heading: '固定版式放不下', bullets: Array.from({ length: 6 }, () => '长'.repeat(100)) }] };
      await expectCode(() => office({ action: 'create', spec: tooManyBullets }), 'office_ppt_capacity_exceeded', /560|放不下/);
      const tooTall = { ...base, sections: [{ kind: 'table', heading: '表格放不下', table: { columns: ['一', '二', '三', '四', '五'], rows: Array.from({ length: 8 }, () => Array.from({ length: 5 }, () => '长'.repeat(120))) } }] };
      await expectCode(() => office({ action: 'create', spec: tooTall }), 'office_ppt_capacity_exceeded', /超出|放不下/);
      for (const badName of ['../escape.pptx', 'C:\\Windows\\escape.pptx', 'wrong-extension.docx']) {
        await expectCode(() => office({ action: 'create', spec: { ...base, outputName: badName } }), 'invalid_filename');
      }
      assert.equal(fs.existsSync(path.join(dir, 'escape.pptx')), false);
      assert.equal(fs.existsSync(path.join(tmpRoot, 'escape.pptx')), false);
      assert.equal(await totalVersions(store), 4, '非法输入或固定版式超限都不能新增产物或版本');

      // 安全边界：篡改真实生成包后重打包，验证器必须逐类拒绝。
      const wordBytes = (await store.readForDownload((await office({ action: 'create', spec: wordSpec('report', '安全结构样本') })).artifactId, 1)).bytes;
      assert.equal(await totalVersions(store), 5);
      async function rejectsWord(mutate, pattern) {
        const parts = partsOf('docx', wordBytes); mutate(parts);
        return await expectCode(() => validateDocxPackage(makeZip(parts)), 'office_docx_security_check_failed', pattern);
      }
      await rejectsWord((p) => p.set('word/_rels/evil.xml.rels', Buffer.from(externalRels(), 'utf8')), /外部关系|外部协议/);
      await rejectsWord((p) => p.set('word/vbaProject.bin', Buffer.from('macro')), /宏|嵌入|VBA|是否兼容|附件|vbaproject/i);
      await rejectsWord((p) => editPart(p, '[Content_Types].xml', (s) => s.replace('wordprocessingml.document.main+xml', 'wordprocessingml.document.macroEnabled.main+xml')), /宏|内容类型|主内容/);
      await rejectsWord((p) => editPart(p, 'word/document.xml', (s) => '<!DOCTYPE w:document [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:document>' + s), /DTD|实体/);
      await rejectsWord((p) => p.delete('word/document.xml'), /缺少必要部件/);
      await rejectsWord((p) => p.set('../evil.xml', Buffer.from('<x/>')), /越界|路径/);
      await rejectsWord((p) => p.set('word/_rels/missing.xml.rels', Buffer.from('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/nope.png"/></Relationships>')), /不存在/);
      const storedDocx = makeZip(partsOf('docx', wordBytes));
      assert.equal(validateDocxPackage(storedDocx).passed, true);
      const corruptDocx = Buffer.from(storedDocx); const at = corruptDocx.indexOf(Buffer.from('<w:document'));
      assert.ok(at > 0); corruptDocx[at + 2] ^= 1;
      await expectCode(() => validateDocxPackage(corruptDocx), 'office_docx_security_check_failed', /CRC|损坏|本地|关系/);
      await expectCode(() => validateDocxPackage(Buffer.from('PK\x03\x04damaged')), 'office_docx_security_check_failed');

      async function rejectsPptx(mutate, pattern) {
        const parts = partsOf('pptx', oldPpt); mutate(parts);
        return await expectCode(() => validatePptxPackage(makeZip(parts)), 'office_pptx_security_check_failed', pattern);
      }
      await rejectsPptx((p) => p.set('ppt/slides/_rels/evil.xml.rels', Buffer.from(externalRels(), 'utf8')), /外部关系|外部协议/);
      await rejectsPptx((p) => p.set('ppt/activeX/activeX1.xml', Buffer.from('<activeX/>')), /ActiveX|宏|嵌入/);
      await rejectsPptx((p) => p.set('ppt/embeddings/unexpected.bin', Buffer.from('payload')), /未授权|嵌入|禁止/);
      await rejectsPptx((p) => editPart(p, 'ppt/presentation.xml', (s) => s.replace('</p:presentation>', '<p:extLst><p:ext><x:externalReference xmlns:x="urn:evil"/></p:ext></p:extLst></p:presentation>')), /外链|宏|外部/);
      const embedding = [...new Set([...partsOf('pptx', oldPpt).keys(), ...readOfficeZip('pptx', oldPpt).parts.keys()])].find((k) => k.startsWith('ppt/embeddings/'));
      assert.ok(embedding, '原生图表应包含数据工作簿');
      await rejectsPptx((p) => p.set(embedding, Buffer.from('not-a-valid-xlsx')), /工作簿|无宏/);
      await rejectsPptx((p) => p.delete('ppt/slides/slide1.xml'), /缺少必要部件/);
      await rejectsPptx((p) => p.set('../evil.xml', Buffer.from('<x/>')), /越界|路径/);
      const pptPkg = makeZip(partsOf('pptx', oldPpt));
      assert.equal(validatePptxPackage(pptPkg).passed, true);
      const corruptPpt = Buffer.from(pptPkg); const pos = corruptPpt.indexOf(Buffer.from('<p:presentation'));
      assert.ok(pos > 0); corruptPpt[pos + 2] ^= 1;
      await expectCode(() => validatePptxPackage(corruptPpt), 'office_pptx_security_check_failed');
      await expectCode(() => validatePptxPackage(Buffer.alloc(16)), 'office_pptx_security_check_failed');
    } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });

  await testCase('Test 98: M2 整合 — 三格式经注册表治理与 failure 回滚、force 不提权、控制台鉴权下载与文件投递边界', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'm2-98-'));
    try {
      let stopped = false;
      const cfg = m2Cfg(app, { governance: { autonomyDailyOfficeCreates: 2, autonomyDailyQQPerPerson: 5, autonomyDailyQQTotal: 5 } });
      const governor = new ExecutionGovernor({ stateDir: path.join(dir, 'state'), getConfig: () => cfg, logger: app.logger, now: () => noon, stopCheck: () => stopped });
      const store = new ArtifactStore({ root: path.join(dir, 'artifacts'), getConfig: () => cfg });
      const office = createOfficeTool({ artifacts: store });
      const registry = new ToolRegistry({ getConfig: () => cfg, governor });
      registry.registerTool(OFFICE_TOOL_SPEC, office);
      const auto = { autonomySelf: true, isOwner: false, trusted: false, peerId: '', conversationKey: '', sessionKey: 'autonomy:m2-98' };
      const owner = { isOwner: true, trusted: true, peerId: '910001', conversationKey: 'private:910001', sessionKey: 'owner:private' };
      const marker = 'SECRET_M2_治理正文与标题_不应进审计';
      const w = await registry.execute('office', { action: 'create', force: true, spec: wordSpec('memo', marker) }, auto);
      assert.equal(w.ok, true); assert.equal(governor.status(noon).totals['office.create'], 1);
      const p = await registry.execute('office', { action: 'create', force: true, spec: minimalPptx('review', marker + '-PPT') }, auto);
      assert.equal(p.ok, true); assert.equal(governor.status(noon).totals['office.create'], 2, '不同格式共用同一自主生成总限额');
      const denied = await expectCode(() => registry.execute('office', { action: 'create', force: true, spec: simpleXlsx(marker + '-被拒') }, auto), 'governance_denied', /target_daily_cap/);
      assert.match(denied.message, /今日 2\/2/);
      assert.equal((await store.list()).length, 2, '被治理拒绝时 handler 不得生成第三份');
      let audit = auditRows(governor);
      assert.equal(audit.filter((e) => e.tool === 'office' && e.action === 'create' && e.bucket === 'office.create' && e.principal === 'autonomy' && e.verdict === 'allowed').length, 2);
      assert.equal(audit.some((e) => e.tool === 'office' && e.verdict === 'denied' && e.reason === 'target_daily_cap'), true);
      assert.equal(JSON.stringify(audit).includes('SECRET_M2_'), false, '治理审计不得包含文档标题或正文');
      assert.equal(JSON.stringify(audit).includes('data:image'), false, '治理审计不得包含内联图片载荷');
      const ownerX = await registry.execute('office', { action: 'create', spec: simpleXlsx('主人自己生成 Excel') }, owner);
      assert.equal(ownerX.ok, true); assert.equal(governor.status(noon).totals['office.create'], 2, '主人的生成不限且不计自主额度');
      assert.equal((await store.list()).length, 3);
      await registry.execute('office', { action: 'templates', force: true }, auto);
      await registry.execute('office', { action: 'get', artifactId: w.artifactId, force: true }, auto);
      assert.equal(governor.status(noon).totals['office.create'], 2, '只读模板/分页查询不占生成额度');
      stopped = true;
      await expectCode(() => registry.execute('office', { action: 'create', force: true, spec: minimalPptx('briefing', '急停后不生成') }, auto), 'governance_stopped', /紧急停止/);
      assert.equal((await store.list()).length, 3);
      stopped = false; // 急停断言完毕，恢复本地假时钟测试的停止开关；生产急停文件未被触碰。

      // 处理失败应回滚已预占额度；下一次成功仍用同一天的第 1 次，而不是漏计。
      const rollbackGov = new ExecutionGovernor({ stateDir: path.join(dir, 'state-rollback'), getConfig: () => cfg, logger: app.logger, now: () => noon });
      const rollbackReg = new ToolRegistry({ getConfig: () => cfg, governor: rollbackGov });
      rollbackReg.registerTool(OFFICE_TOOL_SPEC, office);
      await expectCode(() => rollbackReg.execute('office', { action: 'create', spec: { ...minimalPptx('briefing', '构建前失败'), sections: [] } }, auto), 'office_invalid_spec');
      assert.equal(rollbackGov.status(noon).totals['office.create'] || 0, 0, '失败调用不能偷耗额度');
      const retryAfterFail = await rollbackReg.execute('office', { action: 'create', spec: simpleXlsx('失败回滚后的第一次成功') }, auto);
      assert.equal(retryAfterFail.ok, true); assert.equal(rollbackGov.status(noon).totals['office.create'], 1);
      const auditRoll = auditRows(rollbackGov);
      assert.equal(auditRoll.some((e) => e.verdict === 'failed' && e.tool === 'office'), true);

      // 真实应用装配：office 不占常用列，经 tool_use 生成 Word/PPT 后从鉴权控制台下载原始字节。
      assert.equal(app.registry.isFrequent('office'), false);
      assert.equal(app.registry.isToolEnabled('office'), true);
      const appOwner = { ...owner };
      const w2 = await app.registry.execute('tool_use', { tool: 'office', action: 'create', params: { spec: wordSpec('minutes', 'M2控制台下载回归') } }, appOwner);
      assert.equal(w2.ok, true); assert.equal(w2.mimeType, DOCX_MIME);
      const p2 = await app.registry.execute('tool_use', { tool: 'office', action: 'create', params: { spec: minimalPptx('status_update', 'M2控制台演示稿下载') } }, appOwner);
      assert.equal(p2.ok, true); assert.equal(p2.mimeType, PPTX_MIME);
      const login = await fetch(srv.url + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: srv.auth.passphrase }) });
      assert.equal(login.status, 200); const cookie = login.headers.get('set-cookie').split(';')[0];
      const unauthDoc = await fetch(srv.url + '/api/artifacts/' + w2.artifactId + '/download?version=1');
      assert.equal(unauthDoc.status, 401, '未登录控制台不得下载新格式产物');
      const listRes = await fetch(srv.url + '/api/artifacts', { headers: { cookie } });
      const listed = await listRes.json();
      assert.equal(listRes.status, 200); assert.equal(listed.ok, true);
      for (const [made, mime, mimeRe, template] of [[w2, DOCX_MIME, /wordprocessingml\.document/, 'minutes'], [p2, PPTX_MIME, /presentationml\.presentation/, 'status_update']]) {
        const card = listed.artifacts.find((a) => a.artifact_id === made.artifactId);
        assert.ok(card, '新格式产物应出现在控制台列表'); assert.equal(card.template, template);
        const resp = await fetch(srv.url + '/api/artifacts/' + made.artifactId + '/download?version=1', { headers: { cookie } });
        assert.equal(resp.status, 200); assert.match(resp.headers.get('content-type') || '', mimeRe);
        assert.equal(resp.headers.get('x-artifact-sha256'), made.sha256);
        assert.equal(resp.headers.get('x-content-type-options'), 'nosniff');
        assert.match(resp.headers.get('content-disposition') || '', /attachment/);
        const got = Buffer.from(await resp.arrayBuffer());
        const stored = (await app.artifacts.readForDownload(made.artifactId, 1)).bytes;
        assert.equal(Buffer.compare(got, stored), 0, '下载必须与生成的原件逐字节一致');
        const head = await fetch(srv.url + '/api/artifacts/' + made.artifactId + '/download', { method: 'HEAD', headers: { cookie } });
        assert.equal(head.status, 200); assert.equal(head.headers.get('content-length'), String(stored.length));
        assert.equal((await head.arrayBuffer()).byteLength, 0);
      }
      const page = await fetch(srv.url + '/js/pages/artifacts.js', { headers: { cookie } });
      assert.equal(page.status, 200); const pageText = await page.text();
      assert.ok(pageText.includes('Word') && pageText.includes('PowerPoint') && pageText.includes('.pptx'));

      // 文件投递沿用 M1 受管路径；新增 .docx/.pptx 只以生成原件上传，假客户端不触网。
      const uploads = [];
      let nextId = 0;
      const onebot = { async uploadPrivateFile(userId, payload) { uploads.push({ userId: String(userId), ...payload }); nextId += 1; return { file_id: 'FILE-M2-' + nextId }; } };
      const qq = createQqTool({
        paths: app.paths, getConfig: () => cfg, socialStore: app.socialStore, waitQueue: app.waitQueue, stickers: app.stickers, slang: app.slang,
        memoryService: app.memoryService, onebot, outboxPush: () => { throw new Error('send_file 不走普通消息 outbox'); },
        spillStore: app.spillStore, inboxStore: app.inboxStore, getEventBus: () => null, autonomyStore: null, governor, artifacts: store,
      });
      const ownerToken = app.socialStore.get('private:910001').agentToken;
      const deliverWord = await qq({ action: 'send_file', artifactId: w.artifactId, version: 1, token: ownerToken }, owner);
      assert.equal(deliverWord.ok, true); assert.equal(deliverWord.sent, true); assert.equal(deliverWord.status, 'confirmed');
      assert.equal(deliverWord.receipt.file_id, 'FILE-M2-1'); assert.equal(deliverWord.mimeType, DOCX_MIME);
      const deliverPpt = await qq({ action: 'send_file', artifactId: p.artifactId, version: 1, token: ownerToken }, owner);
      assert.equal(deliverPpt.ok, true); assert.equal(deliverPpt.sent, true); assert.equal(deliverPpt.receipt.file_id, 'FILE-M2-2'); assert.equal(deliverPpt.mimeType, PPTX_MIME);
      assert.equal(uploads.length, 2);
      assert.equal(uploads[0].userId, '910001'); assert.equal(uploads[0].name, w.filename); assert.equal(uploads[1].name, p.filename);
      assert.equal(Buffer.compare(Buffer.from(uploads[0].file.slice('base64://'.length), 'base64'), (await store.readForDownload(w.artifactId, 1)).bytes), 0);
      assert.equal(Buffer.compare(Buffer.from(uploads[1].file.slice('base64://'.length), 'base64'), (await store.readForDownload(p.artifactId, 1)).bytes), 0);
      assert.equal((await store.get(w.artifactId)).deliveries[0].status, 'confirmed');
      assert.equal((await store.get(p.artifactId)).deliveries[0].status, 'confirmed');
    } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });
}
