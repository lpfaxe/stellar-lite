import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ArtifactStore, ArtifactError } from '../core/artifacts/store.js';
import { createOfficeTool, OFFICE_TOOL_SPEC, loadExcelJs } from '../tools/office/index.js';
import { textValue } from '../tools/office/excel-comparison.js';
import { ExecutionGovernor } from '../core/security/execution-governor.js';
import { ToolRegistry } from '../tools/registry.js';
import { createQqTool } from '../tools/qq/index.js';
import { OneBotClient } from '../tools/qq/onebot.js';

function simpleSpec(title) {
  return {
    template: 'comparison_matrix', templateVersion: 1, title,
    columns: [{ key: 'name', label: '名称', width: 22 }, { key: 'score', label: '评分', width: 12 }],
    rows: [{ name: '甲', score: 12.5 }, { name: '乙', score: 8 }],
    summary: ['本表只整理输入，不代表独立核实。'], sources: ['https://example.org/a'],
  };
}
async function rejection(fn) {
  let caught = null;
  try { await fn(); } catch (err) { caught = err; }
  assert.ok(caught, '预期这里应当被拒绝，但没有抛错');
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
function m1Cfg(app, overrides = {}) {
  const base = app.getConfig();
  const merged = {
    ...base,
    ownerQQ: '910001', selfName: 'Cetus',
    snowluma: { ...(base.snowluma || {}), enabled: true },
    tools: { ...(base.tools || {}), enabled: { ...(base.tools?.enabled || {}), office: true } },
    qq: { ...(base.qq || {}), allowPrivates: ['920002'] },
    autonomy: { ...(base.autonomy || {}), maxPerPersonPerDay: 5, maxTotalPerDay: 5 },
    governance: { ...(base.governance || {}), autonomyDailyOfficeCreates: 1, autonomyDailyQQPerPerson: 5, autonomyDailyQQTotal: 5 },
  };
  return { ...merged, ...overrides };
}

export async function runSecretaryM1Tests({ testCase, app, tmpRoot, srv }) {
  const noon = new Date(2026, 11, 14, 12, 0, 0, 0).getTime();

  await testCase('Test 92: M1 办公产物 — 真 XLSX 模板、公式文本隔离、回读校验、不可变版本与缺包错误', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'm1-92-'));
    try {
      const store = new ArtifactStore({ root: path.join(dir, 'artifacts') });
      const office = createOfficeTool({ artifacts: store });
      const templates = await office({ action: 'templates' });
      assert.equal(templates.ok, true);
      assert.deepEqual(templates.templates.map((t) => [t.id, t.version, t.format]), [['comparison_matrix', 1, 'xlsx'], ['report', 1, 'docx'], ['minutes', 1, 'docx'], ['memo', 1, 'docx'], ['briefing', 1, 'pptx'], ['review', 1, 'pptx'], ['status_update', 1, 'pptx']]);
      assert.match(templates.warning, /Excel|WPS|视觉|验收/);

      const dangerous = [
        '=HYPERLINK("http://evil.example","点我")',
        '+SUM(1,2)',
        '-2+3',
        '@SUM(A1)',
        '\t=CMD|calc',
      ];
      const spec = {
        template: 'comparison_matrix', templateVersion: 1, title: '插件对比（危险文本样例）', subtitle: '=2+2',
        columns: [
          { key: 'name', label: '名称', width: 22 }, { key: 'score', label: '评分', width: 12 },
          { key: 'ok', label: '可用', width: 10 }, { key: 'note', label: '备注', width: 30 },
        ],
        rows: [
          { name: dangerous[0], score: 4.25, ok: true, note: '正常说明' },
          { name: dangerous[1], score: -2.5, ok: false, note: dangerous[2] },
          { name: dangerous[3], score: 0, ok: true, note: dangerous[4] },
          { name: '第三方\t工具', score: null, ok: null, note: '' },
          { name: '其他', score: 3, ok: true, note: 'https://example.org/a?x=1' },
        ],
        summary: ['=HYPERLINK("http://evil.example","摘要")'], notes: ['仅为整理'],
        sources: ['https://example.org/a', { label: '文档', url: 'https://example.org/docs' }],
        outputName: '插件调研对比.xlsx',
      };
      const made = await office({ action: 'create', spec, workItemId: 'work_92', runId: 'run_92' });
      assert.equal(made.ok, true);
      assert.equal(made.action, 'create');
      assert.match(made.artifactId, /^art_[a-f0-9]{16}$/);
      assert.equal(made.version, 1);
      assert.equal(made.filename, '插件调研对比.xlsx');
      assert.equal(made.template, 'comparison_matrix');
      assert.equal(made.template_version, 1);
      assert.equal(made.mimeType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      assert.ok(made.bytes > 1000);
      assert.deepEqual(made.library, { name: 'exceljs', version: '4.4.0' });
      assert.equal(made.verification.passed, true);
      assert.ok(made.verification.checks.package && made.verification.checks.reopened);
      assert.equal(made.verification.checks.visual_review, 'not_performed');
      assert.equal(made.verification.formula_like_text_cells_protected >= 7, true);
      assert.ok(made.warnings.length >= 1 && /Excel|WPS|视觉|验收/.test(made.warnings[0]));
      assert.equal(made.parent_version, null);
      assert.equal(made.downloadPath, '/api/artifacts/' + made.artifactId + '/download?version=1');
      assert.match(made.deliveryHint, /send_file/);
      assert.equal(JSON.stringify(made).includes(store.root), false, '工具返回不能暴露本机绝对路径');
      const first = await store.get(made.artifactId);
      assert.equal(first.artifact.work_item_id, 'work_92');
      assert.equal(first.artifact.run_id, 'run_92');
      assert.equal(first.versions.length, 1);
      const original = await store.readForDownload(made.artifactId, 1);
      assert.equal(original.bytes.length, made.bytes);
      assert.equal(crypto.createHash('sha256').update(original.bytes).digest('hex'), made.sha256);

      const ExcelJS = await loadExcelJs();
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(original.bytes);
      assert.deepEqual(wb.worksheets.map((s) => s.name), ['对比矩阵', '统计概览', '说明与来源']);
      assert.ok(wb.worksheets.every((s) => s.state === 'visible'));
      const mx = wb.getWorksheet('对比矩阵');
      assert.equal(textValue(mx.getCell('A1').value), spec.title);
      assert.equal(textValue(mx.getCell('A2').value), '=2+2');
      assert.deepEqual(spec.columns.map((c, j) => textValue(mx.getCell(3, j + 1).value)), spec.columns.map((c) => c.label));
      assert.equal(textValue(mx.getCell('A4').value), dangerous[0]);
      assert.equal(textValue(mx.getCell('A5').value), dangerous[1]);
      assert.equal(textValue(mx.getCell('D5').value), dangerous[2]);
      assert.equal(textValue(mx.getCell('A6').value), dangerous[3]);
      assert.equal(textValue(mx.getCell('D6').value), dangerous[4]);
      assert.equal(mx.getCell('B4').value, 4.25);
      assert.equal(mx.getCell('B5').value, -2.5);
      assert.equal(mx.getCell('B6').value, 0);
      assert.equal(mx.getCell('C4').value, true);
      assert.equal(mx.getCell('C5').value, false);
      let matrixFormulas = 0;
      for (let r = 1; r <= mx.rowCount; r += 1) for (let c = 1; c <= mx.columnCount; c += 1) {
        const cell = mx.getCell(r, c);
        if (cell.type === 6 || cell.formula || cell.hyperlink) matrixFormulas += 1;
      }
      assert.equal(matrixFormulas, 0, '外部文字绝不能成为矩阵中的公式或超链接');
      const views = Array.isArray(mx.views) ? mx.views : [];
      assert.ok(views.some((v) => String(v.state || '').toLowerCase().startsWith('frozen') && v.xSplit === 1 && v.ySplit === 3));
      assert.ok(mx.autoFilter);
      const st = wb.getWorksheet('统计概览');
      assert.deepEqual([1, 2, 3].map((c) => textValue(st.getCell(1, c).value)), ['列名', '字段键', '非空单元格数']);
      const expected = [
        ["C2", "COUNTA('对比矩阵'!A4:A8)", 5], ["C3", "COUNTA('对比矩阵'!B4:B8)", 4],
        ["C4", "COUNTA('对比矩阵'!C4:C8)", 4], ["C5", "COUNTA('对比矩阵'!D4:D8)", 4],
      ];
      let statFormulas = 0;
      for (let r = 1; r <= st.rowCount; r += 1) for (let c = 1; c <= st.columnCount; c += 1) {
        const cell = st.getCell(r, c);
        if (cell.type === 6 || cell.formula || cell.hyperlink) statFormulas += 1;
      }
      assert.equal(statFormulas, expected.length, '只有四个可信统计公式');
      for (const [address, formula, result] of expected) {
        const v = st.getCell(address).value;
        assert.equal(v.formula, formula);
        assert.equal(v.result, result);
      }
      const info = wb.getWorksheet('说明与来源');
      assert.equal(textValue(info.getCell('A1').value), spec.title);
      const infoTexts = [];
      for (let r = 1; r <= info.rowCount; r += 1) for (let c = 1; c <= info.columnCount; c += 1) {
        const cell = info.getCell(r, c);
        assert.equal(cell.type === 6 || Boolean(cell.formula) || Boolean(cell.hyperlink), false);
        const t = textValue(cell.value); if (t) infoTexts.push(t);
      }
      assert.ok(infoTexts.includes('=2+2'), '副标题中的公式样文本应原样保存在说明页');
      assert.ok(infoTexts.includes('=HYPERLINK("http://evil.example","摘要")'), '摘要中的公式样文本必须纯文本保存');
      assert.ok(infoTexts.includes('文档 — https://example.org/docs'));

      const second = await office({ action: 'create', spec: { ...simpleSpec('第二版对比'), basedOnArtifactId: made.artifactId, outputName: '第二版对比.xlsx' } });
      assert.equal(second.artifactId, made.artifactId);
      assert.equal(second.version, 2);
      assert.equal(second.parent_version, 1);
      assert.equal(second.filename, '第二版对比.xlsx');
      assert.notEqual(second.sha256, made.sha256);
      const forward = await store.get(made.artifactId);
      assert.equal(forward.artifact.version, 2);
      assert.equal(forward.versions.length, 2);
      assert.equal(forward.versions[0].version, 1);
      assert.equal(forward.versions[0].sha256, made.sha256, 'v1 的原件摘要必须保持');
      assert.equal(forward.versions[1].version, 2);
      const old = await store.readForDownload(made.artifactId, 1);
      assert.equal(old.sha256, made.sha256);
      assert.equal(old.filename, '插件调研对比.xlsx', '新版本不能改名覆盖旧版本');
      assert.equal(Buffer.compare(old.bytes, original.bytes), 0);
      const invalidParent = await expectCode(() => office({ action: 'create', spec: { ...simpleSpec('无父产物'), basedOnArtifactId: 'art_0000000000000000' } }), 'artifact_not_found');
      assert.match(invalidParent.message, /不存在/);

      const invalidBase = { ...simpleSpec('非法输入样例') };
      const invalidCases = [
        [{ ...invalidBase, template: 'macro_template' }, 'office_template_unsupported'],
        [{ ...invalidBase, templateVersion: 2 }, 'office_template_unsupported'],
        [{ ...invalidBase, columns: [] }, 'office_invalid_spec'],
        [{ ...invalidBase, columns: [{ key: 'x', label: 'X' }, { key: 'x', label: '重复' }] }, 'office_invalid_spec'],
        [{ ...invalidBase, rows: [{ name: '甲', score: 1, extra: '未声明' }] }, 'office_invalid_spec'],
        [{ ...invalidBase, rows: [{ name: { nested: '对象不是文字' }, score: 1 }] }, 'office_invalid_spec'],
        [{ ...invalidBase, rows: [{ name: 'NaN', score: Number.NaN }] }, 'office_invalid_spec'],
        [{ ...invalidBase, rows: Array.from({ length: 501 }, () => ({ name: '过量', score: 1 })) }, 'office_invalid_spec'],
        [{ ...invalidBase, sources: [{ label: '恶意协议', url: 'javascript:alert(1)' }] }, 'office_invalid_spec'],
      ];
      for (const [bad, code] of invalidCases) await expectCode(() => office({ action: 'create', spec: bad }), code);
      await expectCode(() => office({ action: 'create', spec: { ...invalidBase, outputName: '../escape.xlsx' } }), 'invalid_filename');
      await expectCode(() => office({ action: 'create', spec: { ...invalidBase, outputName: 'C:\\Windows\\escape.xlsx' } }), 'invalid_filename');
      await expectCode(() => office({ action: 'explode' }), 'office_unknown_action');
      await expectCode(() => office({ action: 'get' }), 'invalid_artifact_id');
      const afterInvalid = await store.list();
      assert.equal(afterInvalid.length, 1);
      assert.equal(afterInvalid[0].versions.length, 2, '非法输入不能留下新版本或产物');
      assert.equal(fs.readdirSync(path.join(dir, 'artifacts')).some((name) => /escape/i.test(name)), false);

      const unavailable = createOfficeTool({ artifacts: store, loadLibrary: async () => { throw new Error('Cannot find package exceljs'); } });
      const depErr = await expectCode(() => unavailable({ action: 'create', spec: simpleSpec('缺包降级') }), 'office_dependency_missing');
      assert.match(depErr.message, /exceljs@4\.4\.0/);
      assert.match(depErr.message, /不影响其他/);
      // 输入错误先于依赖加载暴露，不被伪装成缺包。
      await expectCode(() => unavailable({ action: 'create', spec: { ...simpleSpec('坏数据先发现'), rows: [] } }), 'office_invalid_spec');
      assert.equal((await unavailable({ action: 'templates' })).ok, true, '查模板不依赖 exceljs');
      assert.equal((await unavailable({ action: 'list' })).count, 1, '查清单不依赖 exceljs');
      assert.equal(fs.existsSync(path.join(dir, 'artifacts', 'objects', made.artifactId, 'v3')), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  await testCase('Test 93: M1 产物库与控制台 — 完整性拒绝、投递核对、崩溃恢复、鉴权下载与 OneBot 上传适配', async () => {
    const ownerCtx = { isOwner: true, trusted: true, peerId: '910001', sessionKey: 'owner:private', conversationKey: 'private:910001' };
    assert.equal(app.registry.isFrequent('office'), false, 'office 只能按需经 tool_use 调用，不占常用工具列');
    assert.equal(app.registry.isToolEnabled('office'), true);
    assert.equal(app.registry.allToolNames().includes('office'), true);
    assert.equal(app.registry.openAiTools().some((t) => t.function?.name === 'office'), false);
    assert.equal(app.registry.specs().find((s) => s.name === 'office').actions.includes('create'), true);
    const viaToolUse = await app.registry.execute('tool_use', { tool: 'office', action: 'templates', params: {} }, ownerCtx);
    assert.equal(viaToolUse.ok, true);
    assert.equal(viaToolUse.templates[0].id, 'comparison_matrix');
    const created = await app.registry.execute('tool_use', { tool: 'office', action: 'create', params: { spec: simpleSpec('控制台交付回归') } }, ownerCtx);
    assert.equal(created.ok, true);
    const id = created.artifactId;
    const originalBytes = (await app.artifacts.readForDownload(id, 1)).bytes;

    const login = await fetch(`${srv.url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: srv.auth.passphrase }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    for (const method of ['GET', 'POST']) {
      const unauth = await fetch(`${srv.url}/api/artifacts`, { method, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
      assert.equal([401, 403, 405].includes(unauth.status), true, '未登录控制台不得读取或修改产物');
    }
    const listRes = await fetch(`${srv.url}/api/artifacts`, { headers: { cookie } });
    assert.equal(listRes.status, 200);
    const listed = await listRes.json();
    assert.equal(listed.ok, true);
    const card = listed.artifacts.find((a) => a.artifact_id === id);
    assert.ok(card, '产物应出现在控制台列表');
    assert.equal(card.sha256, created.sha256);
    assert.equal(card.verification.checks.visual_review, 'not_performed');
    assert.equal(JSON.stringify(listed).includes(app.artifacts.root), false, '列表不能暴露绝对存储路径');
    const detailRes = await fetch(`${srv.url}/api/artifacts/${id}`, { headers: { cookie } });
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json();
    assert.equal(detail.artifact.artifact_id, id);
    assert.equal(detail.artifact.version, 1);
    const dl = await fetch(`${srv.url}/api/artifacts/${id}/download?version=1`, { headers: { cookie } });
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get('content-type') || '', /spreadsheetml/);
    assert.equal(dl.headers.get('x-artifact-sha256'), created.sha256);
    assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
    assert.match(dl.headers.get('content-disposition') || '', /attachment/);
    const downloaded = Buffer.from(await dl.arrayBuffer());
    assert.equal(Buffer.compare(downloaded, originalBytes), 0, '下载字节必须与生成版本完全一致');
    const head = await fetch(`${srv.url}/api/artifacts/${id}/download`, { method: 'HEAD', headers: { cookie } });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(originalBytes.length));
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    const missingRoute = await fetch(`${srv.url}/api/artifacts/${id}/download?version=99`, { headers: { cookie } });
    assert.equal(missingRoute.status, 404);
    assert.equal((await missingRoute.json()).code, 'artifact_version_not_found');

    const unknownDir = path.join(app.artifacts.root, 'outside-check-artifacts');
    assert.equal(fs.existsSync(unknownDir), false);
    await expectCode(() => app.artifacts.readForDownload('../outside-check'), 'invalid_artifact_id');
    await expectCode(() => app.artifacts.readForDownload(id, '1abc'), 'invalid_artifact_version');
    await expectCode(() => app.artifacts.get('art_0000000000000000'), 'artifact_not_found');

    const firstDelivery = await app.artifacts.beginDelivery({ artifact_id: id, version: 1, target: 'owner', principal: 'owner' });
    assert.equal(firstDelivery.status, 'sending');
    const waiting = await app.artifacts.failDelivery(firstDelivery.delivery_id, { uncertain: true, errorCode: 'delivery_unknown', errorSummary: '回归：模拟客户端超时' });
    assert.equal(waiting.status, 'pending');
    const blocked = await expectCode(() => app.artifacts.beginDelivery({ artifact_id: id, version: 1, target: 'owner', principal: 'owner' }), 'delivery_in_progress');
    assert.equal(blocked.details.existingDeliveryId, firstDelivery.delivery_id);
    const unauthResolve = await fetch(`${srv.url}/api/artifacts/deliveries/${firstDelivery.delivery_id}/resolve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'confirmed' }) });
    assert.equal(unauthResolve.status, 401);
    const resolved = await fetch(`${srv.url}/api/artifacts/deliveries/${firstDelivery.delivery_id}/resolve`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ decision: 'confirmed' }) });
    assert.equal(resolved.status, 200);
    const resolvedJson = await resolved.json();
    assert.equal(resolvedJson.ok, true);
    assert.equal(resolvedJson.delivery.status, 'confirmed');
    assert.equal(resolvedJson.delivery.resolution, 'owner_confirmed');
    const again = await fetch(`${srv.url}/api/artifacts/deliveries/${firstDelivery.delivery_id}/resolve`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ decision: 'failed' }) });
    assert.equal(again.status, 409);
    assert.equal((await again.json()).code, 'delivery_not_pending');

    const crashBefore = await app.artifacts.beginDelivery({ artifact_id: id, version: 1, target: 'owner', principal: 'owner' });
    assert.equal(crashBefore.status, 'sending');
    // 新实例模拟进程中断后重启：不能把发送中当成失败而放开重试。
    const restarted = new ArtifactStore({ root: app.artifacts.root });
    const recovered = await restarted.get(id);
    const afterCrash = recovered.deliveries.find((d) => d.delivery_id === crashBefore.delivery_id);
    assert.equal(afterCrash.status, 'pending');
    assert.equal(afterCrash.error_code, 'delivery_interrupted');
    await expectCode(() => app.artifacts.beginDelivery({ artifact_id: id, version: 1, target: 'owner', principal: 'owner' }), 'delivery_in_progress');
    const released = await restarted.resolveDelivery(crashBefore.delivery_id, 'failed');
    assert.equal(released.status, 'failed');
    assert.equal(released.resolution, 'owner_rejected');
    const nextTry = await restarted.beginDelivery({ artifact_id: id, version: 1, target: 'owner', principal: 'owner' });
    assert.notEqual(nextTry.delivery_id, crashBefore.delivery_id, '只有人工核对未收到后才开放新投递');
    await restarted.failDelivery(nextTry.delivery_id, { uncertain: false, errorCode: 'delivery_failed', errorSummary: '回归清理' });

    // 独立临时库验证：篡改字节必须被摘要拒绝。
    const tamperDir = path.join(tmpRoot, 'm1-93-tamper');
    try {
      const ts = new ArtifactStore({ root: path.join(tamperDir, 'artifacts') });
      const tOffice = createOfficeTool({ artifacts: ts });
      const tMade = await tOffice({ action: 'create', spec: simpleSpec('完整性校验样件') });
      const file = path.join(ts.root, 'objects', tMade.artifactId, 'v1', tMade.filename);
      const good = fs.readFileSync(file);
      const changed = Buffer.from(good); changed[changed.length - 1] ^= 0x01;
      fs.writeFileSync(file, changed);
      await expectCode(() => ts.readForDownload(tMade.artifactId, 1), 'artifact_integrity_error');
      await expectCode(() => ts.beginDelivery({ artifact_id: tMade.artifactId, version: 1, target: 'owner', principal: 'owner' }), 'artifact_integrity_error');
    } finally {
      fs.rmSync(tamperDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }

    const client = new OneBotClient(() => ({}));
    const calls = [];
    client.call = async (action, params) => { calls.push({ action, params }); return { file_id: 'fake-file-93', message_id: 'fake-msg-93' }; };
    const uploaded = await client.uploadPrivateFile('910001', { file: 'base64://QUJD', name: '样例.xlsx' });
    assert.equal(uploaded.file_id, 'fake-file-93');
    assert.deepEqual(calls, [{ action: 'upload_private_file', params: { user_id: 910001, file: 'base64://QUJD', name: '样例.xlsx', upload_file: true } }]);
    assert.equal('uploadPrivateFile' in client, true);
  });

  await testCase('Test 94: M1 QQ 文件投递 — 只认受管产物，成功回执才确认，超时待核对不自动重发，明确失败回滚额度', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'm1-94-'));
    try {
      const cfg = m1Cfg(app);
      const store = new ArtifactStore({ root: path.join(dir, 'artifacts'), getConfig: () => cfg });
      const office = createOfficeTool({ artifacts: store });
      const make = async (title) => await office({ action: 'create', spec: simpleSpec(title) });
      const a1 = await make('SECRET_标题_94_正确投递');
      const a2 = await make('超时待核对样件');
      const a3 = await make('明确失败可重试样件');
      const a4 = await make('无回执样件');
      const stateDir = path.join(dir, 'state');
      const governor = new ExecutionGovernor({ stateDir, getConfig: () => cfg, logger: app.logger, now: () => noon });
      const sends = [];
      let uploadImpl = async () => ({ file_id: 'UNSET' });
      const onebot = { async uploadPrivateFile(userId, payload) { sends.push({ userId: String(userId), ...payload }); return await uploadImpl(userId, payload); } };
      const qq = createQqTool({
        paths: app.paths, getConfig: () => cfg, socialStore: app.socialStore, waitQueue: app.waitQueue, stickers: app.stickers,
        slang: app.slang, memoryService: app.memoryService, onebot, outboxPush: () => { throw new Error('send_file 不应进入普通消息 outbox'); },
        spillStore: app.spillStore, inboxStore: app.inboxStore, getEventBus: () => null, autonomyStore: null, governor, artifacts: store,
      });
      const auto = { autonomySelf: true, isOwner: true, trusted: true, peerId: '910001', conversationKey: '', sessionKey: 'autonomy:m1-94' };
      assert.equal(governor.principalOf(auto), 'autonomy');
      uploadImpl = async () => ({ file_id: 'FILE94-OK', message_id: 'MSG94-OK' });
      const ok = await qq({ action: 'send_file', artifactId: a1.artifactId, version: 1, force: true }, auto);
      assert.equal(ok.ok, true); assert.equal(ok.sent, true); assert.equal(ok.status, 'confirmed');
      assert.equal(ok.action, 'send_file'); assert.equal(ok.artifactId, a1.artifactId); assert.equal(ok.version, 1);
      assert.equal(ok.filename, a1.filename); assert.equal(ok.sha256, a1.sha256);
      assert.equal(ok.receipt.file_id, 'FILE94-OK'); assert.equal(ok.messageId, 'MSG94-OK');
      assert.equal(sends.length, 1); assert.equal(sends[0].userId, '910001'); assert.equal(sends[0].name, a1.filename);
      assert.equal(sends[0].file.startsWith('base64://'), true);
      const sentBytes = Buffer.from(sends[0].file.slice('base64://'.length), 'base64');
      assert.equal(Buffer.compare(sentBytes, (await store.readForDownload(a1.artifactId, 1)).bytes), 0, '上传字节必须是受管版本原件');
      assert.equal(governor.status(noon).totals['qq.outbound'], 1);
      assert.equal(governor.status(noon).counts['qq.outbound|private:910001'], 1);
      assert.equal(auditRows(governor).some((e) => e.tool === 'qq' && e.action === 'file' && e.verdict === 'allowed' && e.principal === 'autonomy'), true);
      assert.equal(JSON.stringify(await store.get(a1.artifactId)).includes('base64://'), false);
      const delivered = await store.get(a1.artifactId);
      assert.equal(delivered.deliveries.length, 1); assert.equal(delivered.deliveries[0].status, 'confirmed');
      assert.equal(delivered.deliveries[0].principal, 'autonomy'); assert.equal(delivered.deliveries[0].receipt.file_id, 'FILE94-OK');

      for (const badKey of ['filePath', 'file_path', 'path', 'url', 'content', 'base64']) {
        const err = await expectCode(() => qq({ action: 'send_file', key: 'private:910001', artifactId: a1.artifactId, [badKey]: 'C:/不存在的路径.xlsx' }, auto), 'artifact_path_not_allowed');
        assert.match(err.message, /受管产物/);
      }
      const other = await expectCode(() => qq({ action: 'send_file', key: 'private:920002', artifactId: a1.artifactId }, { isOwner: true, trusted: true, peerId: '910001' }), 'artifact_delivery_owner_only');
      assert.match(other.message, /主人本人私聊/);
      assert.equal(sends.length, 1, '非法路径或其他会话不能到达上传后端');
      assert.equal((await store.get(a1.artifactId)).deliveries.length, 1, '前置拒绝不产生投递记录');

      const disabledCfg = m1Cfg(app, { snowluma: { ...(cfg.snowluma || {}), enabled: false } });
      const disabledQq = createQqTool({
        paths: app.paths, getConfig: () => disabledCfg, socialStore: app.socialStore, waitQueue: app.waitQueue, stickers: app.stickers,
        slang: app.slang, memoryService: app.memoryService, onebot, outboxPush: () => {}, spillStore: app.spillStore, inboxStore: app.inboxStore,
        getEventBus: () => null, autonomyStore: null, governor, artifacts: store,
      });
      const sim = await disabledQq({ action: 'send_file', artifactId: a2.artifactId }, auto);
      assert.equal(sim.ok, false); assert.equal(sim.sent, false); assert.equal(sim.simulated, true); assert.equal(sim.code, 'delivery_simulated');
      assert.equal(sends.length, 1); assert.equal((await store.get(a2.artifactId)).deliveries.length, 0, '未启用通道不建投递记录');

      uploadImpl = async () => { const e = new Error('upload timeout'); e.name = 'TimeoutError'; throw e; };
      const pending1 = await qq({ action: 'send_file', artifactId: a2.artifactId }, auto);
      assert.equal(pending1.ok, false); assert.equal(pending1.sent, false); assert.equal(pending1.deliveryPending, true);
      assert.equal(pending1.code, 'delivery_unknown'); assert.equal(pending1.status, 'pending'); assert.ok(pending1.deliveryId);
      assert.equal(sends.length, 2);
      assert.equal(governor.status(noon).totals['qq.outbound'], 2, '未知结果保留额度，不能因不确定就回滚');
      const pendingRecord = (await store.get(a2.artifactId)).deliveries.find((d) => d.delivery_id === pending1.deliveryId);
      assert.equal(pendingRecord.status, 'pending'); assert.equal(pendingRecord.error_code, 'delivery_unknown');
      assert.equal(auditRows(governor).some((e) => e.verdict === 'pending' && e.reason === 'delivery_unknown' && e.action === 'file'), true);
      const retryBlocked = await expectCode(() => qq({ action: 'send_file', artifactId: a2.artifactId, version: 1 }, auto), 'delivery_in_progress');
      assert.equal(retryBlocked.details.existingDeliveryId, pending1.deliveryId);
      assert.equal(sends.length, 2, '待核对期间重复调用绝不能二次上传');
      assert.equal(governor.status(noon).totals['qq.outbound'], 2, '被阻止的重复请求不占第二次额度');
      const rejected = await store.resolveDelivery(pending1.deliveryId, 'failed');
      assert.equal(rejected.status, 'failed'); assert.equal(rejected.resolution, 'owner_rejected');
      uploadImpl = async () => ({ file_id: 'FILE94-RETRY', message_id: 'MSG94-RETRY' });
      const retried = await qq({ action: 'send_file', artifactId: a2.artifactId }, auto);
      assert.equal(retried.ok, true); assert.equal(retried.deliveryId !== pending1.deliveryId, true); assert.equal(retried.receipt.file_id, 'FILE94-RETRY');
      assert.equal(sends.length, 3); assert.equal(governor.status(noon).totals['qq.outbound'], 3);
      const a2Deliveries = (await store.get(a2.artifactId)).deliveries;
      assert.deepEqual(a2Deliveries.map((d) => d.status), ['failed', 'confirmed']);

      // 明确失败：状态失败、额度回滚；不阻塞随后的人工/调用方重试。
      uploadImpl = async () => { throw new Error('上传被明确拒绝'); };
      const failed = await qq({ action: 'send_file', artifactId: a3.artifactId }, auto);
      assert.equal(failed.ok, false); assert.equal(failed.sent, false); assert.equal(failed.code, 'delivery_failed'); assert.equal(failed.status, 'failed');
      assert.equal(failed.deliveryPending, undefined);
      assert.equal(sends.length, 4); assert.equal(governor.status(noon).totals['qq.outbound'], 3, '明确失败必须回滚占用额度');
      assert.equal(auditRows(governor).some((e) => e.verdict === 'skipped' && e.reason === 'no_effective_action'), true);
      uploadImpl = async () => ({ file_id: 'FILE94-AFTER-FAIL' });
      const afterFail = await qq({ action: 'send_file', artifactId: a3.artifactId, version: 1 }, auto);
      assert.equal(afterFail.ok, true); assert.equal(afterFail.receipt.file_id, 'FILE94-AFTER-FAIL');
      assert.equal(sends.length, 5); assert.equal(governor.status(noon).totals['qq.outbound'], 4);

      // 回执缺 file_id 同样不可声称成功，进入待核对并占额度。
      uploadImpl = async () => ({ message_id: 'NO-FILE-ID' });
      const noReceipt = await qq({ action: 'send_file', artifactId: a4.artifactId }, auto);
      assert.equal(noReceipt.ok, false); assert.equal(noReceipt.sent, false); assert.equal(noReceipt.deliveryPending, true);
      assert.equal(noReceipt.code, 'delivery_unknown'); assert.equal(noReceipt.status, 'pending'); assert.equal(sends.length, 6);
      assert.equal(governor.status(noon).totals['qq.outbound'], 5);
      const a4Delivery = (await store.get(a4.artifactId)).deliveries[0];
      assert.equal(a4Delivery.status, 'pending'); assert.equal(a4Delivery.error_code, 'delivery_unknown'); assert.equal(a4Delivery.receipt, null);
      const auditText = JSON.stringify(auditRows(governor));
      assert.equal(auditText.includes('SECRET_标题_94'), false, '治理审计不得保存产物标题/内容');
      assert.equal(auditText.includes('base64://'), false, '治理审计不得保存文件载荷');

      // 额度不足发生在真正上传前：不产生新上传，投递被明确记为治理拒绝失败。
      const tightCfg = m1Cfg(app, { governance: { ...(cfg.governance || {}), autonomyDailyQQPerPerson: 0, autonomyDailyQQTotal: 5 } });
      const tightGov = new ExecutionGovernor({ stateDir: path.join(dir, 'state-tight'), getConfig: () => tightCfg, logger: app.logger, now: () => noon });
      const tightQq = createQqTool({
        paths: app.paths, getConfig: () => tightCfg, socialStore: app.socialStore, waitQueue: app.waitQueue, stickers: app.stickers,
        slang: app.slang, memoryService: app.memoryService, onebot, outboxPush: () => {}, spillStore: app.spillStore, inboxStore: app.inboxStore,
        getEventBus: () => null, autonomyStore: null, governor: tightGov, artifacts: store,
      });
      const beforeDenied = sends.length;
      const denied = await expectCode(() => tightQq({ action: 'send_file', artifactId: a1.artifactId }, auto), 'governance_denied', /target_daily_cap/);
      assert.match(denied.message, /今日 0\/0/);
      assert.equal(sends.length, beforeDenied, '治理拒绝必须先于上传');
      const deniedDeliveries = (await store.get(a1.artifactId)).deliveries;
      assert.equal(deniedDeliveries.length, 2); assert.equal(deniedDeliveries.find((d) => d.status === 'failed')?.error_code, 'governance_denied');
      assert.equal(tightGov.status(noon).totals['qq.outbound'], undefined);
      assert.equal(auditRows(tightGov).some((e) => e.tool === 'qq' && e.action === 'file' && e.verdict === 'denied' && e.principal === 'autonomy'), true);

      // 急停同上：不能触达 OneBot，并留下明确的未发送失败记录。
      const stoppedGov = new ExecutionGovernor({ stateDir: path.join(dir, 'state-stopped'), getConfig: () => cfg, logger: app.logger, now: () => noon, stopCheck: () => true });
      const stoppedQq = createQqTool({
        paths: app.paths, getConfig: () => cfg, socialStore: app.socialStore, waitQueue: app.waitQueue, stickers: app.stickers,
        slang: app.slang, memoryService: app.memoryService, onebot, outboxPush: () => {}, spillStore: app.spillStore, inboxStore: app.inboxStore,
        getEventBus: () => null, autonomyStore: null, governor: stoppedGov, artifacts: store,
      });
      const beforeStop = sends.length;
      await expectCode(() => stoppedQq({ action: 'send_file', artifactId: a1.artifactId, version: 1 }, auto), 'governance_stopped', /紧急停止/);
      assert.equal(sends.length, beforeStop);
      const stopDl = (await store.get(a1.artifactId)).deliveries.at(-1);
      assert.equal(stopDl.status, 'failed'); assert.equal(stopDl.error_code, 'governance_stopped');
      assert.equal(stoppedGov.status(noon).totals['qq.outbound'], undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  await testCase('Test 95: M1 办公治理 — 自主生成限次、主人不受限、force 不提权、急停与缺包错误经注册表保真', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'm1-95-'));
    try {
      const stateDir = path.join(dir, 'state');
      const cfg = m1Cfg(app);
      let stopped = false;
      const governor = new ExecutionGovernor({ stateDir, getConfig: () => cfg, logger: app.logger, now: () => noon, stopCheck: () => stopped });
      const store = new ArtifactStore({ root: path.join(dir, 'artifacts') });
      const office = createOfficeTool({ artifacts: store });
      const registry = new ToolRegistry({ getConfig: () => cfg, governor });
      registry.registerTool(OFFICE_TOOL_SPEC, office);
      const auto = { autonomySelf: true, isOwner: false, trusted: false, peerId: '', conversationKey: '', sessionKey: 'autonomy:m1-95' };
      const owner = { isOwner: true, trusted: true, peerId: '910001', conversationKey: 'private:910001', sessionKey: 'owner:private' };
      const bodyMarker = 'SECRET_TITLE_95_不应进审计';
      const first = await registry.execute('office', { action: 'create', force: true, spec: simpleSpec(bodyMarker) }, auto);
      assert.equal(first.ok, true);
      assert.equal(first.version, 1);
      assert.equal(governor.status(noon).totals['office.create'], 1);
      assert.equal(governor.status(noon).counts['office.create|autonomy:m1-95'], 1);
      const audit = auditRows(governor);
      assert.equal(audit.some((e) => e.principal === 'autonomy' && e.tool === 'office' && e.action === 'create' && e.bucket === 'office.create' && e.verdict === 'allowed' && e.count === 1), true);
      assert.equal(JSON.stringify(audit).includes(bodyMarker), false, '办公生成审计不能保存标题或表格正文');
      const over = await expectCode(() => registry.execute('office', { action: 'create', force: true, spec: simpleSpec('第二次应被拒绝') }, auto), 'governance_denied', /target_daily_cap/);
      assert.match(over.message, /今日 1\/1/);
      assert.equal((await store.list()).length, 1, '被额度拒绝时不得触达办公 handler 生成第二份');
      const ownerMade = await registry.execute('office', { action: 'create', spec: simpleSpec('主人自己的办公稿') }, owner);
      assert.equal(ownerMade.ok, true);
      assert.equal(governor.status(noon).totals['office.create'], 1, '主人的调用不计入自主额度');
      assert.equal((await store.list()).length, 2);
      const readAuto = await registry.execute('office', { action: 'templates', force: true }, auto);
      assert.equal(readAuto.ok, true);
      assert.equal(governor.status(noon).totals['office.create'], 1, '只读模板不应占生成额度');
      await expectCode(() => registry.execute('office', { action: 'delete', force: true, artifactId: first.artifactId }, auto), 'governance_denied', /office_action_owner_only/);
      assert.equal((await store.list()).length, 2);

      const unknown = await expectCode(() => registry.execute('office', { action: 'not_an_action' }, owner), 'office_unknown_action');
      assert.match(unknown.message, /可用 action/);
      assert.ok(unknown.cause instanceof Error, '自纠提示包装须保留原错误对象');
      const invalid = await expectCode(() => registry.execute('office', { action: 'create', spec: { ...simpleSpec('坏规格'), rows: [] } }, owner), 'office_invalid_spec');
      assert.ok(invalid instanceof Error);
      const unavailableReg = new ToolRegistry({ getConfig: () => cfg });
      unavailableReg.registerTool(OFFICE_TOOL_SPEC, createOfficeTool({ artifacts: store, loadLibrary: async () => { throw new Error('missing optional exceljs'); } }));
      const dep = await expectCode(() => unavailableReg.execute('office', { action: 'create', spec: simpleSpec('缺包经注册表仍可识别') }, owner), 'office_dependency_missing');
      assert.match(dep.message, /exceljs@4\.4\.0/);
      assert.match(dep.message, /可用 action/);
      assert.equal(dep.cause?.code, 'office_dependency_missing');

      stopped = true;
      await expectCode(() => registry.execute('office', { action: 'templates' }, auto), 'governance_stopped', /紧急停止/);
      await expectCode(() => registry.execute('office', { action: 'create', spec: simpleSpec('急停后不能生成') }, owner), 'governance_stopped', /紧急停止/);
      assert.equal(governor.status(noon).stop, true);
      assert.equal((await store.list()).length, 2, '急停拒绝所有新生成，不限问题目只读调用也一并阻断');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
}
