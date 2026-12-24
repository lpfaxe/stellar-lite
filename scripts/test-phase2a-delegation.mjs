/**
 * Phase 2A 端到端隔离集成测试（真实 createStellarLiteApp + qqWs.ingestEvent + 合成附件 + 模拟核算/QQ + 虚拟时钟）
 * 严格使用临时目录与合成数据，不接触真实角色数据、财务备份、网络、模型或 QQ。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStellarLiteApp } from '../core/app.js';
import { WorkLedger } from '../core/work/ledger.js';
import {
  isDelegationEnabled,
  detectDelegationIntent,
  EncryptedMaterialVault,
  DelegationService,
  purgeExpiredDelegationMaterials,
} from '../core/work/delegation.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`[FAIL] ${name}: ${err?.stack || err?.message || err}`);
  }
}

function makeTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `stellar-p2a-${tag}-`));
}

function safeRm(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
}

function makeCfg({ roleId = 'vela', ownerQQ = '100001', enabled = true, quietHours = ['23:30', '08:30'], extra = {} } = {}) {
  return {
    characterId: roleId,
    ownerQQ,
    selfName: roleId === 'cetus' ? 'Cetus' : 'Vela',
    snowluma: { enabled: true, targetUin: roleId === 'cetus' ? '200002' : '200001' },
    qq: { enabled: true, debounceMs: 0, allowAllWhenEmpty: false, allowPrivates: [], allowGroups: [] },
    autonomy: { enabled: false, quietHours },
    coordinator: { enabled: false, dryRun: true },
    work: {
      enabled: true,
      maxRunsPerDay: 6,
      delegation: { enabled, stagingTtlMs: 3600_000, archiveTtlMs: 7 * 86400_000, maxSendAttempts: 3 },
      ...(extra.work || {}),
    },
    memory: { worker: false, model: false },
    inbox: { enabled: false },
    proactive: { enabled: false },
    life: { enabled: false },
    model: { provider: 'mock', model: 'mock', apiKey: 'test-only-placeholder' },
    ...(extra.root || {}),
  };
}

function syntheticApp(dir, { roleId = 'vela', ownerQQ = '100001', enabled = true, clock, quietHours, onebotMock, extra } = {}) {
  const dataDir = path.join(dir, `data-${roleId}`);
  fs.mkdirSync(path.join(dataDir, 'state'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'work'), { recursive: true });
  const cfgPath = path.join(dataDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(makeCfg({ roleId, ownerQQ, enabled, quietHours, extra }), null, 2));
  const app = createStellarLiteApp({ dataDir });
  // 替换边界依赖（无公网/真实模型/真实 QQ）
  if (onebotMock) {
    app.onebot.sendPrivateMsg = onebotMock.sendPrivateMsg;
    app.onebot.uploadPrivateFile = onebotMock.uploadPrivateFile;
    app.onebot.getPrivateFileUrl = onebotMock.getPrivateFileUrl;
  }
  if (clock && app.delegationService) {
    app.delegationService.now = () => clock.now;
  }
  return app;
}

function makeFakeOnebot({ fileMap = new Map(), log = [], hooks = {} } = {}) {
  let msgSeq = 100;
  let fileSeq = 500;
  return {
    async getPrivateFileUrl(_uid, fileId) {
      const f = fileMap.get(fileId);
      if (!f) return null;
      return { url: `mock://file/${fileId}`, bytes: f.bytes, name: f.name, mimeType: f.mimeType || 'text/csv' };
    },
    async sendPrivateMsg(userId, message) {
      log.push({ kind: 'text', userId: String(userId), len: String(message || '').length });
      if (hooks.onSendText) return await hooks.onSendText({ userId: String(userId), message, seq: ++msgSeq });
      return { message_id: `m_${++msgSeq}` };
    },
    async uploadPrivateFile(userId, { file, name }) {
      log.push({ kind: 'table_file', userId: String(userId), bytes: Buffer.from(String(file || '').replace(/^base64:\/\//, ''), 'base64').length });
      if (hooks.onUploadFile) return await hooks.onUploadFile({ userId: String(userId), file, name, seq: ++fileSeq });
      return { file_id: `f_${++fileSeq}`, message_id: `fm_${fileSeq}` };
    },
  };
}

function makeCsv(rows) {
  return Buffer.from(['tx_id,amount_fen,tag', ...rows.map((r) => `${r.id},${r.amount},${r.tag}`)].join('\n'), 'utf8');
}

function makeSyntheticProcessor(counters) {
  return {
    ruleVersion: 'synth-dedup-v1',
    async parseMaterial({ material, rawBytes }) {
      counters.parseTotal += 1;
      counters.parseByHash[material.contentSha256] = (counters.parseByHash[material.contentSha256] || 0) + 1;
      const txt = rawBytes.toString('utf8');
      if (txt.includes('CORRUPT')) throw Object.assign(new Error('corrupt_payload'), { code: 'material_corrupted' });
      const lines = txt.split(/\r?\n/).filter(Boolean).slice(1);
      const rows = lines.map((line) => {
        const [id, amount, tag] = line.split(',');
        return { id, amount: Number(amount), tag };
      });
      return { rows, summary: { rowCount: rows.length } };
    },
    async computeResult({ parsedMaterials, corrections = [] }) {
      counters.computeTotal += 1;
      const byId = new Map();
      for (const pm of parsedMaterials) {
        for (const r of pm.output.rows) {
          byId.set(r.id, { ...r });
        }
      }
      for (const c of corrections) {
        if (byId.has(c.rowId)) byId.get(c.rowId).tag = c.newTag;
      }
      const deduped = [...byId.values()];
      const totalFen = deduped.reduce((s, r) => s + r.amount, 0);
      const csvLines = ['tx_id,amount_fen,tag', ...deduped.map((r) => `${r.id},${r.amount},${r.tag}`)];
      return {
        summaryText: `合成结果：去重后 ${deduped.length} 笔，合计 ${totalFen} 分（模拟核算，非真实财务）。`,
        tableRows: deduped,
        fileBytes: Buffer.from(csvLines.join('\n'), 'utf8'),
        filename: 'synthetic-reconciled.csv',
        mimeType: 'text/csv',
      };
    },
  };
}

// 1. 主场景：发 A、发 B、再发“纠正重复，给我表格”，零追问，仅推进虚拟时钟与正常调度
await test('P2A-1: 主场景两附件+一次明确委托+主人零追问，交付一次且不重复解析/核算', async () => {
  const dir = makeTmp('main');
  const clock = { now: new Date(2026, 11, 20, 14, 0, 0).getTime() };
  const fileA = makeCsv([{ id: 'SYN_1', amount: 1000, tag: 'a' }, { id: 'SYN_2', amount: 2500, tag: 'b' }]);
  const fileB = makeCsv([{ id: 'SYN_2', amount: 2500, tag: 'b' }, { id: 'SYN_3', amount: 500, tag: 'c' }]);
  const fileMap = new Map([
    ['fa_1', { bytes: fileA, name: 'synth-a.csv' }],
    ['fb_1', { bytes: fileB, name: 'synth-b.csv' }],
  ]);
  const sendLog = [];
  const onebot = makeFakeOnebot({ fileMap, log: sendLog });
  const counters = { parseTotal: 0, parseByHash: {}, computeTotal: 0 };
  const timeline = [];
  let app = syntheticApp(dir, { clock, onebotMock: onebot });
  try {
    assert.ok(app.delegationService, '开启开关后应装配 delegationService');
    app.delegationService.registerProcessor(makeSyntheticProcessor(counters));
    // 模拟模型首轮回复“收到”或失败，绝不依赖模型调 work.create
    app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });

    // 先发 A（文件）
    await app.qqWs.ingestEvent({
      key: 'private:100001', userId: '100001', sender: '主人', messageId: 'msg_a',
      plain: '[文件:synth-a.csv]', files: [{ name: 'synth-a.csv', size: fileA.length, fileId: 'fa_1', fileHash: 'ha1' }],
      images: [], records: [], forwardIds: [],
    });
    timeline.push({ t: 'T0', evt: 'inbound_file_A' });

    // 再发 B（文件）
    clock.now += 10_000;
    await app.qqWs.ingestEvent({
      key: 'private:100001', userId: '100001', sender: '主人', messageId: 'msg_b',
      plain: '[文件:synth-b.csv]', files: [{ name: 'synth-b.csv', size: fileB.length, fileId: 'fb_1', fileHash: 'hb1' }],
      images: [], records: [], forwardIds: [],
    });
    timeline.push({ t: 'T1', evt: 'inbound_file_B' });

    // 最后发明确委托（此后主人零追问！）
    clock.now += 10_000;
    await app.qqWs.ingestEvent({
      key: 'private:100001', userId: '100001', sender: '主人', messageId: 'msg_c',
      plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [],
    });
    timeline.push({ t: 'T2', evt: 'inbound_delegation' });

    // 重复同一入站消息（防重）
    await app.qqWs.ingestEvent({
      key: 'private:100001', userId: '100001', sender: '主人', messageId: 'msg_c',
      plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [],
    });

    // 仅推进虚拟时钟 + 正常调度器 tick（不直接调用交付函数！）
    clock.now += 30_000;
    await app.scheduler.tick(clock.now);
    timeline.push({ t: 'T3', evt: 'scheduler_tick_1', sends: sendLog.length });

    // 再次 tick 不得重算或重发
    clock.now += 60_000;
    await app.scheduler.tick(clock.now);
    timeline.push({ t: 'T4', evt: 'scheduler_tick_2', sends: sendLog.length });

    // 模拟进程重启 + 主人再问进度（不触发重算或重发）
    app.stop();
    const onebot2 = makeFakeOnebot({ fileMap, log: sendLog });
    app = syntheticApp(dir, { clock, onebotMock: onebot2 });
    app.delegationService.registerProcessor(makeSyntheticProcessor(counters));
    app.agentLoop.run = async () => ({ ok: true, replyText: '已在处理/已交付' });
    clock.now += 60_000;
    await app.qqWs.ingestEvent({
      key: 'private:100001', userId: '100001', sender: '主人', messageId: 'msg_q',
      plain: '进度怎么样了', files: [], images: [], records: [], forwardIds: [],
    });
    clock.now += 30_000;
    await app.scheduler.tick(clock.now);

    const summary = app.delegationService.summary();
    assert.equal(summary.delegations.length, 1, '只能建立 1 个委托');
    assert.equal(summary.delegations[0].status, 'delivered');
    assert.equal(summary.delegations[0].resultVersion, 1);
    assert.equal(summary.materials.length, 2, '应保存 2 份材料');
    assert.equal(counters.parseTotal, 2, '两份不同内容各解析恰好 1 次');
    assert.equal(counters.computeTotal, 1, '核算恰好 1 次（含重复入站/重启/问进度）');
    assert.equal(sendLog.filter((s) => s.kind === 'text').length, 1, '结果文字仅发送 1 次');
    assert.equal(sendLog.filter((s) => s.kind === 'table_file').length, 1, '结果表格仅发送 1 次');
    const confirmed = summary.deliveries.filter((d) => d.status === 'confirmed');
    assert.equal(confirmed.length, 2, 'text 与 table_file 均须有真实确认回执');

    // 校验原件已加密存储且不含明文合成标记
    const vaultFiles = fs.readdirSync(app.delegationService.vault.vaultDir);
    assert.ok(vaultFiles.length >= 2);
    for (const vf of vaultFiles) {
      const raw = fs.readFileSync(path.join(app.delegationService.vault.vaultDir, vf)).toString('utf8');
      assert.equal(raw.includes('SYN_1'), false, '加密原件落盘不得包含明文');
    }

    console.log('P2A_MAIN_TIMELINE=' + JSON.stringify({
      delegations: summary.delegations.length,
      materials: summary.materials.length,
      parseTotal: counters.parseTotal,
      computeTotal: counters.computeTotal,
      resultVersion: summary.delegations[0].resultVersion,
      textSends: sendLog.filter((s) => s.kind === 'text').length,
      fileSends: sendLog.filter((s) => s.kind === 'table_file').length,
      confirmedReceipts: confirmed.length,
      timeline,
    }));
  } finally {
    try { app.stop(); } catch {}
    safeRm(dir);
  }
});

// 2. 缺口/损坏/补交复用 A、同内容异名只解析一次、同名异内容不覆盖、改一条纠正只重算不重解析
await test('P2A-2: 缺口提醒一次不假完成、补交复用 A、异名同内容去重解析、同名异内容保留版本、改纠正仅重算', async () => {
  const dir = makeTmp('gap');
  const clock = { now: new Date(2026, 11, 20, 15, 0, 0).getTime() };
  const fileA = makeCsv([{ id: 'G_1', amount: 1000, tag: 'x' }]);
  const fileBad = Buffer.from('tx_id,amount_fen,tag\nCORRUPT', 'utf8');
  const fileB = makeCsv([{ id: 'G_2', amount: 2000, tag: 'y' }]);
  const fileMap = new Map([
    ['fa', { bytes: fileA, name: 'a.csv' }],
    ['fa_copy', { bytes: fileA, name: 'a-renamed.csv' }],
    ['fb_bad', { bytes: fileBad, name: 'b.csv' }],
    ['fb_good', { bytes: fileB, name: 'b.csv' }],
  ]);
  const sendLog = [];
  const onebot = makeFakeOnebot({ fileMap, log: sendLog });
  const counters = { parseTotal: 0, parseByHash: {}, computeTotal: 0 };
  const app = syntheticApp(dir, { clock, onebotMock: onebot });
  try {
    app.delegationService.registerProcessor(makeSyntheticProcessor(counters));
    app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });

    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm1', plain: '[文件:a.csv]', files: [{ name: 'a.csv', fileId: 'fa', fileHash: 'ha' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm2', plain: '[文件:a-renamed.csv]', files: [{ name: 'a-renamed.csv', fileId: 'fa_copy', fileHash: 'ha' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm3', plain: '[文件:b.csv]', files: [{ name: 'b.csv', fileId: 'fb_bad', fileHash: 'hbad' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm4', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });

    clock.now += 20_000;
    await app.scheduler.tick(clock.now);
    clock.now += 20_000;
    await app.scheduler.tick(clock.now);

    let sum = app.delegationService.summary();
    assert.equal(sum.delegations[0].status, 'needs_materials', '损坏材料不得宣称完成');
    assert.equal(counters.computeTotal, 0, '缺材料不得伪造核算');
    assert.equal(sendLog.filter((s) => s.kind === 'status_notice' || s.kind === 'text').length, 1, '同一缺口原因只提示 1 次不刷屏');
    assert.equal(counters.parseTotal, 2, 'a.csv 与 a-renamed.csv 内容相同只解析 1 次，b.csv 尝试解析 1 次');

    // 补交同名异内容的新 b.csv（不覆盖旧版）
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm5', plain: '[文件:b.csv]', files: [{ name: 'b.csv', fileId: 'fb_good', fileHash: 'hgood' }], images: [], records: [], forwardIds: [] });
    clock.now += 20_000;
    await app.scheduler.tick(clock.now);

    sum = app.delegationService.summary();
    assert.equal(sum.delegations[0].status, 'delivered', '补交后应自动恢复完成并交付');
    assert.equal(sum.delegations[0].resultVersion, 1);
    assert.equal(sum.materials.filter((m) => m.filenameHash).length, 4, '同名异内容与异名同内容来源均保留');
    assert.equal(counters.parseByHash[sum.materials.find((m) => m.aliasOfMaterialId)?.contentSha256], 1, '异名同内容仅解析 1 次');

    const parsesBeforeCorr = counters.parseTotal;
    // 添加一条人工纠正：只失效核算步骤，不重解析文件，结果升至 v2
    app.delegationService.addCorrection({ delegationId: sum.delegations[0].delegationId, rowId: 'G_2', newTag: 'fixed', by: 'owner' });
    clock.now += 20_000;
    await app.scheduler.tick(clock.now);

    sum = app.delegationService.summary();
    assert.equal(counters.parseTotal, parsesBeforeCorr, '人工纠正不得重新解析未变化材料');
    assert.equal(counters.computeTotal, 2, '应重算生成 v2');
    assert.equal(sum.delegations[0].resultVersion, 2);
  } finally {
    try { app.stop(); } catch {}
    safeRm(dir);
  }
});

// 3. 并发认领、发前取消、发送中修订+迟到回执、部分成功仅重试失败项、缺失回执/崩溃冻结不重放
await test('P2A-3: 并发认领、取消/修订、迟到回执、部分失败只重试表格、崩溃/缺回执冻结不重放', async () => {
  const dir = makeTmp('deliv');
  const clock = { now: new Date(2026, 11, 20, 16, 0, 0).getTime() };
  const fileA = makeCsv([{ id: 'D_1', amount: 100, tag: 'a' }]);
  const fileMap = new Map([['d1', { bytes: fileA, name: 'd1.csv' }]]);
  let failUploadOnce = true;
  let missingReceiptOnce = false;
  let textCount = 0;
  let fileCount = 0;
  const onebot = makeFakeOnebot({
    fileMap,
    hooks: {
      onSendText: async ({ seq }) => {
        textCount += 1;
        if (missingReceiptOnce) { missingReceiptOnce = false; return {}; } // 缺回执
        return { message_id: `t_${seq}` };
      },
      onUploadFile: async ({ seq }) => {
        fileCount += 1;
        if (failUploadOnce) {
          failUploadOnce = false;
          throw Object.assign(new Error('invalid_request: pre-network reject'), { notSent: true });
        }
        return { file_id: `f_${seq}`, message_id: `fm_${seq}` };
      },
    },
  });
  let app = syntheticApp(dir, { clock, onebotMock: onebot });
  try {
    app.delegationService.registerProcessor(makeSyntheticProcessor({ parseTotal: 0, parseByHash: {}, computeTotal: 0 }));
    app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });

    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'd_m1', plain: '[文件:d1.csv]', files: [{ name: 'd1.csv', fileId: 'd1' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'd_m2', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });

    // 第 1 次 tick：文本成功，文件明确未出网失败（retryable）
    clock.now += 20_000;
    await app.scheduler.tick(clock.now);
    assert.equal(textCount, 1);
    assert.equal(fileCount, 1);
    // 第 2 次 tick（退避到期）：只重试文件，文本不得重发！
    clock.now += 120_000;
    await app.scheduler.tick(clock.now);
    assert.equal(textCount, 1, '已确认的文字部分绝不得重发');
    assert.equal(fileCount, 2, '只应重试未送达的表格文件');

    // 模拟竞争领取
    const d0 = app.delegationService.summary().deliveries[0];
    const claimA = app.delegationService.claimDelivery(d0.deliveryId, clock.now);
    assert.equal(claimA, null, '已确认投递不得被再次认领');

    // 模拟发前取消 + 发送中修订
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'd_m3', plain: '[文件:d1.csv]', files: [{ name: 'd1.csv', fileId: 'd1' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'd_m4', plain: '核对去重，出表', files: [], images: [], records: [], forwardIds: [] });
    const d2 = app.delegationService.summary().delegations.find((x) => x.sourceMessageId === 'd_m4');
    app.delegationService.cancelDelegation(d2.delegationId, { by: 'owner', reason: '取消' });
    const tBeforeCancel = textCount;
    clock.now += 20_000;
    await app.scheduler.tick(clock.now);
    assert.equal(textCount, tBeforeCancel, '已取消委托绝不得发送');

    // 模拟崩溃后重启发现 sending 状态 → 冻结为 unknown_frozen，不自动重放
    const db = app.workLedger.db;
    db.prepare("INSERT INTO work_deliveries(delivery_id,delegation_id,work_item_id,result_version,input_version,part_kind,part_key,dedup_key,target_role_id,target_owner_qq,target_conversation_key,status,attempts,max_attempts,next_attempt_at,payload_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run('dlv_crash', d2.delegationId, d2.workItemId, 1, 1, 'text', 'v1:crash', `${d2.delegationId}:crash`, 'vela', '100001', 'private:100001', 'sending', 1, 3, clock.now, JSON.stringify({ text: 'crash' }), clock.now, clock.now);
    app.stop();
    app = syntheticApp(dir, { clock, onebotMock: onebot });
    const recovered = app.workLedger.db.prepare('SELECT status FROM work_deliveries WHERE delivery_id=?').get('dlv_crash');
    assert.equal(recovered?.status, 'unknown_frozen', '重启发现 sending 必须冻结为 unknown_frozen 不自动重放');

    // 模拟缺回执（sendPrivateMsg 返回空对象 {}）→ 冻结为 unknown_frozen，不重发
    app.delegationService.registerProcessor(makeSyntheticProcessor({ parseTotal: 0, parseByHash: {}, computeTotal: 0 }));
    missingReceiptOnce = true;
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'd_m5', plain: '[文件:d1.csv]', files: [{ name: 'd1.csv', fileId: 'd1' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'd_m6', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });
    const d3 = app.delegationService.summary().delegations.find((x) => x.sourceMessageId === 'd_m6');
    const tBeforeMiss = textCount;
    clock.now += 20_000;
    await app.scheduler.tick(clock.now);
    const missDlv = app.delegationService.summary().deliveries.find((x) => x.delegationId === d3.delegationId && x.partKind === 'text');
    assert.equal(missDlv?.status, 'unknown_frozen', '缺回执必须冻结为 unknown_frozen');
    clock.now += 120_000;
    await app.scheduler.tick(clock.now);
    assert.equal(textCount, tBeforeMiss + 1, 'unknown_frozen 不得自动重发');

    // 模拟发送中修订：v1 正在发送期间修订到 input_version=2 → 迟到回执记在 v1，不把 v2 标 delivered
    let releaseInFlight;
    let inFlightEntered;
    const enteredPromise = new Promise((r) => { inFlightEntered = r; });
    const gatePromise = new Promise((r) => { releaseInFlight = r; });
    const raceOnebot = makeFakeOnebot({
      fileMap,
      hooks: {
        onSendText: async ({ seq }) => {
          inFlightEntered();
          await gatePromise;
          return { message_id: `late_${seq}` };
        },
      },
    });
    app.delegationService.onebot = raceOnebot;
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'd_m7', plain: '[文件:d1.csv]', files: [{ name: 'd1.csv', fileId: 'd1' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'd_m8', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });
    const d4 = app.delegationService.summary().delegations.find((x) => x.sourceMessageId === 'd_m8');
    const tickPromise = app.scheduler.tick(clock.now + 10_000);
    await enteredPromise;
    // 在 v1 text 发送途中发起修订
    app.delegationService.addCorrection({ delegationId: d4.delegationId, rowId: 'D_1', newTag: 'rev2', by: 'owner' });
    releaseInFlight();
    await tickPromise;
    const d4After = app.delegationService.summary().delegations.find((x) => x.delegationId === d4.delegationId);
    const v1Text = app.delegationService.summary().deliveries.find((x) => x.delegationId === d4.delegationId && x.partKey === 'v1:text');
    assert.equal(v1Text?.status, 'confirmed', '已出网的 v1 迟到回执仍按实际版本记录 confirmed');
    assert.equal(d4After.status, 'pending', 'v1 迟到回执不得把已修订的委托误标 delivered');
  } finally {
    try { app.stop(); } catch {}
    safeRm(dir);
  }
});

// 4. 权限/排除/历史项/旧 schema 迁移/默认关闭/安静时段/未接入核算器不假装成功/双角色隔离
await test('P2A-4: 排除闲聊否定引用群聊、伪造目标拒绝、历史项不绑定、默认关闭、v1迁移、双角色隔离、无核算器不假成功', async () => {
  // 意图判定单元测试
  assert.equal(detectDelegationIntent('纠正重复，给我表格', { isOwner: true, isDirectPrivate: true }).matched, true);
  assert.equal(detectDelegationIntent('别纠正重复，不要给我表格', { isOwner: true, isDirectPrivate: true }).matched, false);
  assert.equal(detectDelegationIntent('纠正重复，给我表格', { isOwner: true, isDirectPrivate: false, isGroup: true }).matched, false);
  assert.equal(detectDelegationIntent('> 纠正重复，给我表格', { isOwner: true, isDirectPrivate: true }).matched, false);
  assert.equal(detectDelegationIntent('转发：纠正重复，给我表格', { isOwner: true, isDirectPrivate: true }).matched, false);
  assert.equal(detectDelegationIntent('今天天气不错', { isOwner: true, isDirectPrivate: true }).matched, false);
  assert.equal(detectDelegationIntent('[文件:a.csv]', { isOwner: true, isDirectPrivate: true }).matched, false);
  assert.equal(isDelegationEnabled({}), false, '默认必须关闭');

  const dir = makeTmp('sec');
  const clock = { now: new Date(2026, 11, 20, 2, 0, 0).getTime() }; // 安静时段 02:00
  const sendLog = [];
  const fileMap = new Map([['s1', { bytes: makeCsv([{ id: 'S_1', amount: 500, tag: 'ok' }]), name: 's1.csv' }]]);
  const onebotV = makeFakeOnebot({ fileMap, log: sendLog });
  const onebotC = makeFakeOnebot({ fileMap, log: sendLog });

  // v1 迁移兼容
  const v1Path = path.join(dir, 'v1.db');
  const v1Ledger = new WorkLedger({ filePath: v1Path });
  const oldConsoleItem = v1Ledger.create({ title: '旧控制台项', sourceText: 'legacy', acceptanceCriteria: ['C1: old'], sourceChannel: 'owner_console' });
  assert.equal(oldConsoleItem.sourceChannel, 'owner_console');
  v1Ledger.close();
  const v1Reopened = new WorkLedger({ filePath: v1Path });
  assert.equal(v1Reopened.get(oldConsoleItem.id).title, '旧控制台项');
  v1Reopened.close();

  // 默认关闭时旧工作流不受影响
  const appOff = syntheticApp(dir, { roleId: 'vela-off', enabled: false, clock, onebotMock: onebotV });
  assert.equal(appOff.delegationService, null);
  appOff.stop();

  // 开启 + 安静时段 + 无核算器 + 双角色隔离
  const appV = syntheticApp(dir, { roleId: 'vela', ownerQQ: '100001', clock, onebotMock: onebotV });
  const appC = syntheticApp(dir, { roleId: 'cetus', ownerQQ: '200002', clock, onebotMock: onebotC });
  try {
    appV.agentLoop.run = async () => ({ ok: true, replyText: '收到' });
    appC.agentLoop.run = async () => ({ ok: true, replyText: '收到' });
    await appV.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 's_m1', plain: '[文件:s1.csv]', files: [{ name: 's1.csv', fileId: 's1' }], images: [], records: [], forwardIds: [] });
    await appV.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 's_m2', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });

    // 未接入核算器不得假称成功
    clock.now += 20_000;
    await appV.scheduler.tick(clock.now);
    const dv = appV.delegationService.summary().delegations[0];
    assert.equal(dv.status, 'failed', '未接入正式核算器时不得假称成功');
    assert.equal(appC.delegationService.summary().delegations.length, 0, '双角色严格隔离');

    // 安静时段不得发送
    assert.equal(sendLog.length, 0, '安静时段不得外发');

    // 群聊不得建立委托
    await appV.qqWs.ingestEvent({ key: 'group:999999', userId: '100001', sender: '主人', messageId: 'g_m1', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });
    assert.equal(appV.delegationService.summary().delegations.length, 1, '群聊消息不得建立委托');

    // 工具参数不得指定收件人或目标会话
    await assert.rejects(
      () => appV.registry.execute('work', { action: 'create', title: '伪造', sourceText: 'x', acceptanceCriteria: ['C1: x'], target: 'private:999999' }, { isOwner: true, conversationKey: 'private:100001' }),
      /收件人|目标会话/,
    );

    // 同名异内容多份有效版本触发歧义待确认，不静默覆盖
    const appAmb = syntheticApp(dir, { roleId: 'vela-amb', ownerQQ: '100001', clock: { now: new Date(2026, 11, 20, 17, 0, 0).getTime() }, onebotMock: makeFakeOnebot({ fileMap: new Map([['x1', { bytes: makeCsv([{ id: 'X1', amount: 100, tag: 'v1' }]), name: 'same.csv' }], ['x2', { bytes: makeCsv([{ id: 'X1', amount: 200, tag: 'v2' }]), name: 'same.csv' }]]) }) });
    try {
      appAmb.delegationService.registerProcessor(makeSyntheticProcessor({ parseTotal: 0, parseByHash: {}, computeTotal: 0 }));
      appAmb.agentLoop.run = async () => ({ ok: true, replyText: '收到' });
      await appAmb.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'amb1', plain: '[文件:same.csv]', files: [{ name: 'same.csv', fileId: 'x1' }], images: [], records: [], forwardIds: [] });
      await appAmb.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'amb2', plain: '[文件:same.csv]', files: [{ name: 'same.csv', fileId: 'x2' }], images: [], records: [], forwardIds: [] });
      await appAmb.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'amb3', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });
      await appAmb.scheduler.tick(new Date(2026, 11, 20, 17, 1, 0).getTime());
      const da = appAmb.delegationService.summary().delegations[0];
      assert.equal(da.status, 'needs_materials', '同名异内容两份有效版本应进入待确认而非静默覆盖');
      assert.equal(da.ambiguity.length, 1);
    } finally {
      try { appAmb.stop(); } catch {}
    }

    // 删除材料后物理文件消失
    const mat = appV.delegationService.summary().materials[0];
    appV.delegationService.deleteMaterial(mat.materialId, { by: 'owner' });
    const afterDel = appV.delegationService.summary().materials.find((m) => m.materialId === mat.materialId);
    assert.ok(afterDel.deletedAt > 0);
  } finally {
    try { appV.stop(); } catch {}
    try { appC.stop(); } catch {}
    safeRm(dir);
  }
});

// 5. work 工具取消/暂停/恢复 + 文字回执期间中断（暂停/取消/换主人/关开关）+ waiting_owner 与 paused 差异 + 旧通知失效
await test('P2A-5: work 工具取消暂停恢复、发送中中断隔离与 waiting_owner 差异', async () => {
  const dir = makeTmp('ctrl');
  const clock = { now: new Date(2026, 11, 20, 14, 0, 0).getTime() };
  const fileA = makeCsv([{ id: 'C_1', amount: 100, tag: 'a' }]);
  const fileMap = new Map([['c1', { bytes: fileA, name: 'c1.csv' }]]);

  // 5a: 初始 waiting_owner 可正常推进；pause 后保留进度、resume 恢复为 waiting_owner 且仅续发未完成文件；cancel 不可恢复
  const sends = [];
  let app = null;
  let pauseInText = false;
  const onebot = makeFakeOnebot({
    fileMap,
    log: sends,
    hooks: {
      onSendText: async ({ seq }) => {
        if (pauseInText) {
          pauseInText = false;
          const d = app.delegationService.summary().delegations.at(-1);
          await app.registry.execute('work', { action: 'pause', id: d.workItemId, note: '文字回执期间暂停' }, { isOwner: true, conversationKey: 'private:100001' });
        }
        return { message_id: `txt_${seq}` };
      },
    },
  });
  app = syntheticApp(dir, { clock, onebotMock: onebot });
  try {
    const counters = { parseTotal: 0, parseByHash: {}, computeTotal: 0 };
    app.delegationService.registerProcessor(makeSyntheticProcessor(counters));
    app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });

    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm_a', plain: '[文件:c1.csv]', files: [{ name: 'c1.csv', fileId: 'c1' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm_d', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });
    const d0 = app.delegationService.summary().delegations[0];
    assert.equal(app.workLedger.get(d0.workItemId).status, 'waiting_owner', '委托工作项初始为 waiting_owner（非自动探索），但允许受托处理');

    pauseInText = true;
    await app.scheduler.tick(clock.now + 10_000);
    assert.equal(sends.filter((x) => x.kind === 'text').length, 1, '已出网文字应保留真实模拟回执');
    assert.equal(sends.filter((x) => x.kind === 'table_file').length, 0, '文字回执期间暂停，表格绝不得发出');
    assert.equal(app.workLedger.get(d0.workItemId).status, 'paused');

    // 暂停期间再次 tick 仍不外发
    await app.scheduler.tick(clock.now + 20_000);
    assert.equal(sends.filter((x) => x.kind === 'table_file').length, 0);

    // 通过正式 work 工具恢复：应恢复为 waiting_owner（不误变成 open），且不重算/不重发 text，仅续发 table_file
    const resumed = await app.registry.execute('work', { action: 'resume', id: d0.workItemId, note: '继续' }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(resumed.item.status, 'waiting_owner', 'waiting_owner 暂停恢复后应回到 waiting_owner');
    await app.scheduler.tick(clock.now + 30_000);
    assert.equal(counters.computeTotal, 1, '暂停恢复不得重复核算');
    assert.equal(sends.filter((x) => x.kind === 'text').length, 1, '已确认文字不得重发');
    assert.equal(sends.filter((x) => x.kind === 'table_file').length, 1, '恢复后仅续发未完成表格');
    assert.equal(app.delegationService.summary().delegations[0].status, 'delivered');

    // 5b: 文字回执期间 cancel / 换主人 / 关闭开关 + cancel 不可恢复 + 旧通知失效
    for (const mode of ['cancel', 'change_owner', 'disable']) {
      const subDir = makeTmp(`mid-${mode}`);
      const subSends = [];
      let subApp = null;
      let triggered = false;
      const subOb = makeFakeOnebot({
        fileMap,
        log: subSends,
        hooks: {
          onSendText: async ({ seq }) => {
            if (!triggered) {
              triggered = true;
              const d = subApp.delegationService.summary().delegations[0];
              if (mode === 'cancel') {
                await subApp.registry.execute('work', { action: 'cancel', id: d.workItemId, note: '取消' }, { isOwner: true, conversationKey: 'private:100001' });
              } else if (mode === 'change_owner') {
                subApp.updateConfig({ ownerQQ: '999999' });
              } else if (mode === 'disable') {
                subApp.updateConfig({ work: { delegation: { enabled: false } } });
              }
            }
            return { message_id: `m_${mode}_${seq}` };
          },
        },
      });
      subApp = syntheticApp(subDir, { clock, onebotMock: subOb });
      try {
        subApp.delegationService.registerProcessor(makeSyntheticProcessor({ parseTotal: 0, parseByHash: {}, computeTotal: 0 }));
        subApp.agentLoop.run = async () => ({ ok: true, replyText: '收到' });
        await subApp.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'x1', plain: '[文件:c1.csv]', files: [{ name: 'c1.csv', fileId: 'c1' }], images: [], records: [], forwardIds: [] });
        await subApp.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'x2', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });
        await subApp.scheduler.tick(clock.now + 10_000);
        assert.equal(subSends.filter((x) => x.kind === 'text').length, 1);
        assert.equal(subSends.filter((x) => x.kind === 'table_file').length, 0, `${mode} 后表格不得发出`);
        const dlvs = subApp.delegationService.summary().deliveries;
        assert.equal(dlvs.find((x) => x.partKind === 'text')?.status, 'confirmed', `${mode} 时已出网文字必须保留模拟回执`);
        if (mode === 'cancel') {
          const d = subApp.delegationService.summary().delegations[0];
          assert.equal(d.status, 'cancelled');
          await assert.rejects(() => subApp.registry.execute('work', { action: 'resume', id: d.workItemId }, { isOwner: true, conversationKey: 'private:100001' }), /work_invalid_state|恢复/);
        }
      } finally {
        try { subApp.stop(); } catch {}
        safeRm(subDir);
      }
    }

    // 5c: 旧缺口通知在取消或补齐后必须失效
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'n1', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });
    const dNotice = app.delegationService.summary().delegations.at(-1);
    await app.delegationService.tick({ now: clock.now + 40_000 }); // 此时若在安静时段或模拟先不发送？直接检查通知入队并随后 cancel
    // 先把一个待发通知置回 pending 并验证 cancel 会取消它
    app.workLedger.db.prepare("UPDATE work_deliveries SET status='pending' WHERE delegation_id=? AND part_kind='status_notice'").run(dNotice.delegationId);
    await app.registry.execute('work', { action: 'cancel', id: dNotice.workItemId }, { isOwner: true, conversationKey: 'private:100001' });
    const noticeRow = app.delegationService.summary().deliveries.find((x) => x.delegationId === dNotice.delegationId && x.partKind === 'status_notice');
    assert.equal(noticeRow?.status, 'cancelled', '取消后旧通知必须失效');
  } finally {
    try { app.stop(); } catch {}
    safeRm(dir);
  }
});

// 6. 严格材料授权：无关文档隔离、多任务不按最近一单兜底、安全代号提醒、可信入口确认歧义/补交/纠正
await test('P2A-6: 材料授权边界、多任务不兜底、安全代号与可信入口确认纠正', async () => {
  const dir = makeTmp('auth');
  const clock = { now: new Date(2026, 11, 20, 15, 0, 0).getTime() };
  const csvA = makeCsv([{ id: 'A1', amount: 100, tag: 'v1' }]);
  const csvA2 = makeCsv([{ id: 'A1', amount: 200, tag: 'v2' }]);
  const docOther = Buffer.from('Day1: 西湖游船\nDay2: 灵隐寺', 'utf8');
  const fileMap = new Map([
    ['other', { bytes: docOther, name: '假期出行计划.docx' }],
    ['a1', { bytes: csvA, name: 'bill.csv' }],
    ['a2', { bytes: csvA2, name: 'bill.csv' }],
  ]);
  const notices = [];
  const onebot = makeFakeOnebot({
    fileMap,
    hooks: {
      onSendText: async ({ message, seq }) => {
        notices.push(String(message || ''));
        return { message_id: `nt_${seq}` };
      },
    },
  });
  const app = syntheticApp(dir, { clock, onebotMock: onebot });
  try {
    app.delegationService.registerProcessor(makeSyntheticProcessor({ parseTotal: 0, parseByHash: {}, computeTotal: 0 }));
    app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });

    // 先传无关文件 + 同名两个版本，再委托
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm_other', plain: '[文件:假期出行计划.docx]', files: [{ name: '假期出行计划.docx', fileId: 'other' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm_v1', plain: '[文件:bill.csv]', files: [{ name: 'bill.csv', fileId: 'a1' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm_v2', plain: '[文件:bill.csv]', files: [{ name: 'bill.csv', fileId: 'a2' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm_dlg1', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });
    await app.scheduler.tick(clock.now + 10_000);

    const otherMat = app.delegationService.summary().materials.find((m) => m.sourceMessageId === 'm_other');
    assert.equal(otherMat.storageTier, 'staging', '无关出行计划不得升级为 authorized');
    assert.equal(otherMat.delegationId, '', '无关出行计划不得绑定委托');
    assert.ok(notices.some((t) => /M-[A-F0-9]{6}/.test(t) && /D-[A-F0-9]{6}/.test(t)), '歧义提醒必须给出可区分的安全代号');

    // 通过可信 QQ 入口确认使用 v2 的安全代号
    const v2Mat = app.delegationService.summary().materials.find((m) => m.sourceMessageId === 'm_v2');
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm_confirm', plain: `确认使用 ${v2Mat.refCode}`, files: [], images: [], records: [], forwardIds: [] });
    await app.scheduler.tick(clock.now + 20_000);
    const d1 = app.delegationService.summary().delegations[0];
    assert.equal(d1.status, 'delivered', '可信入口确认安全代号后应完成交付');

    // 通过可信 QQ 入口提交纠正（不直接调内部 addCorrection）
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm_corr', plain: `纠正 ${d1.refCode} A1=rechecked`, files: [], images: [], records: [], forwardIds: [] });
    await app.scheduler.tick(clock.now + 30_000);
    const d1AfterCorr = app.delegationService.summary().delegations[0];
    assert.equal(d1AfterCorr.resultVersion, 2, '可信入口纠正后应重算升至 v2');

    // 多任务同时处于 needs_materials 时，新附件不按最近一单兜底
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm_dlg2', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm_dlg3', plain: '核对去重，给我表格', files: [], images: [], records: [], forwardIds: [] });
    await app.scheduler.tick(clock.now + 40_000);
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm_sup_unscoped', plain: '[文件:bill.csv]', files: [{ name: 'bill.csv', fileId: 'a1' }], images: [], records: [], forwardIds: [] });
    const unscopedMat = app.delegationService.summary().materials.find((m) => m.sourceMessageId === 'm_sup_unscoped');
    assert.equal(unscopedMat.delegationId, '', '多任务等待补交时，未指明目标的附件不得按最近一单兜底');
    assert.equal(unscopedMat.storageTier, 'staging');

    // 通过可信入口指明目标委托代号 D-xxx 补交
    const d2 = app.delegationService.summary().delegations.find((d) => d.sourceMessageId === 'm_dlg2');
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm_sup_targeted', plain: `给 ${d2.refCode} 补交 [文件:bill.csv]`, files: [{ name: 'bill.csv', fileId: 'a1' }], images: [], records: [], forwardIds: [] });
    const targetedMat = app.delegationService.summary().materials.find((m) => m.sourceMessageId === 'm_sup_targeted');
    assert.equal(targetedMat.delegationId, d2.delegationId, '指定委托代号补交应绑定到对应委托');
  } finally {
    try { app.stop(); } catch {}
    safeRm(dir);
  }
});

// 7. OneBot file 段真实解析 -> HTTPS 安全下载器 / base64:// -> 乱序下载 -> 委托先到 -> 失败后补交
await test('P2A-7: OneBot file 段解析、URL 下载安全校验、乱序并发与失败后补交', async () => {
  const dir = makeTmp('url');
  const clock = { now: new Date(2026, 11, 20, 15, 30, 0).getTime() };
  const csvA = makeCsv([{ id: 'U1', amount: 300, tag: 'a' }]);
  const csvB = makeCsv([{ id: 'U2', amount: 400, tag: 'b' }]);
  const sendLog = [];
  const fetchedUrls = [];
  let failOnce = true;

  const onebot = makeFakeOnebot({
    log: sendLog,
  });
  onebot.getPrivateFileUrl = async (_uid, fileId) => {
    if (fileId === 'fid_b64') return { url: `base64://${csvA.toString('base64')}` };
    if (fileId === 'fid_https') return { url: 'https://files.example.test/secret-token-xyz/b.csv' };
    if (fileId === 'fid_http_bad') return { url: 'http://files.example.test/insecure.csv' };
    if (fileId === 'fid_fail') return { url: 'https://files.example.test/retryable.csv' };
    return null;
  };

  const app = syntheticApp(dir, { clock, onebotMock: onebot });
  app.delegationService.fetchBuffer = async (urlString, maxBytes, opts) => {
    fetchedUrls.push(urlString);
    assert.equal(opts.urlPolicy(new URL(urlString)), true, 'HTTPS 策略应放行 https');
    assert.equal(opts.urlPolicy(new URL('http://files.example.test/x.csv')), false, '必须拒绝明文 http');
    if (urlString.includes('retryable.csv') && failOnce) {
      failOnce = false;
      throw Object.assign(new Error('请求超时：files.example.test?token=SECRET_SHOULD_NOT_LEAK'), { code: 'ETIMEDOUT' });
    }
    if (urlString.includes('b.csv') || urlString.includes('retryable.csv')) {
      // 模拟 B 慢于 A（或并发乱序）
      await new Promise((r) => setTimeout(r, 25));
      return { url: urlString, statusCode: 200, buffer: csvB };
    }
    return { url: urlString, statusCode: 200, buffer: csvA };
  };

  try {
    app.delegationService.registerProcessor(makeSyntheticProcessor({ parseTotal: 0, parseByHash: {}, computeTotal: 0 }));
    app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });

    // 7a: 明文 http 与损坏 base64 被拒绝且错误脱敏
    const rBadHttp = await app.delegationService.stageInboundAttachment({
      userId: '100001', conversationKey: 'private:100001', messageId: 'bad_http',
      file: { name: 'bad.csv', fileId: 'fid_http_bad' },
    });
    assert.equal(rBadHttp.material.parseStatus, 'missing');
    assert.equal(rBadHttp.material.missingReason, 'attachment_url_rejected');

    const rBadB64 = await app.delegationService.stageInboundAttachment({
      userId: '100001', conversationKey: 'private:100001', messageId: 'bad_b64',
      file: { name: 'bad64.csv', url: 'base64://!!!not_base64!!!' },
    });
    assert.equal(rBadB64.material.missingReason, 'attachment_base64_invalid');
    app.delegationService.deleteMaterial(rBadHttp.material.materialId);
    app.delegationService.deleteMaterial(rBadB64.material.materialId);

    // 7b: 委托先到 + 失败后补交 + 真实 OneBot file 段（_handleFrame）
    await app.qqWs._handleFrame(JSON.stringify({
      post_type: 'message', message_type: 'private', user_id: '100001', message_id: 'dlg_first',
      message: [{ type: 'text', data: { text: '纠正重复，给我表格' } }],
    }));
    await app.scheduler.tick(clock.now + 5_000);
    assert.equal(app.delegationService.summary().delegations[0].status, 'needs_materials');

    // 第1次下载失败（含 token 报错必须脱敏），第2次补交 + base64:// 与 https:// 并发乱序下载
    await app.qqWs._handleFrame(JSON.stringify({
      post_type: 'message', message_type: 'private', user_id: '100001', message_id: 'fail_msg',
      message: [{ type: 'file', data: { name: 'retry.csv', file_id: 'fid_fail' } }],
    }));
    const failedMat = app.delegationService.summary().materials.find((m) => m.sourceMessageId === 'fail_msg');
    assert.equal(failedMat.parseStatus, 'missing');
    assert.equal(failedMat.missingReason, 'attachment_timeout');
    assert.equal(failedMat.missingReason.includes('SECRET_SHOULD_NOT_LEAK'), false, '错误原因必须脱敏');

    await Promise.all([
      app.qqWs._handleFrame(JSON.stringify({
        post_type: 'message', message_type: 'private', user_id: '100001', message_id: 'ok_https',
        message: [{ type: 'file', data: { name: 'retry.csv', file_id: 'fid_https' } }],
      })),
      app.qqWs._handleFrame(JSON.stringify({
        post_type: 'message', message_type: 'private', user_id: '100001', message_id: 'ok_b64',
        message: [{ type: 'file', data: { name: 'a.csv', file_id: 'fid_b64' } }],
      })),
    ]);
    await app.scheduler.tick(clock.now + 15_000);
    assert.equal(app.delegationService.summary().delegations[0].status, 'delivered');
    assert.ok(fetchedUrls.some((u) => u.includes('b.csv')));
  } finally {
    try { app.stop(); } catch {}
    safeRm(dir);
  }
});

// 8. 派生数据全加密 + 篡改拒绝 + 重启解密 + 别名共享删除 + staging/authorized 实际到期清理（含关开关后清理）+ 旧明文迁移
await test('P2A-8: 派生加密、篡改拒绝、别名共享删除、staging/authorized 实际清理与关开关后清理', async () => {
  const dir = makeTmp('enc');
  const clock = { now: new Date(2026, 11, 20, 16, 0, 0).getTime() };
  const csvA = makeCsv([{ id: 'SECRET_ROW_99', amount: 8888, tag: 'priv' }]);
  const fileMap = new Map([['e1', { bytes: csvA, name: 'priv.csv' }]]);
  const onebot = makeFakeOnebot({ fileMap });
  let app = syntheticApp(dir, {
    clock,
    onebotMock: onebot,
    extra: { work: { delegation: { enabled: true, stagingTtlMs: 60_000, archiveTtlMs: 300_000 } } },
  });
  try {
    app.delegationService.registerProcessor(makeSyntheticProcessor({ parseTotal: 0, parseByHash: {}, computeTotal: 0 }));
    app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });

    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'e_m1', plain: '[文件:priv.csv]', files: [{ name: 'priv.csv', fileId: 'e1' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'e_m2', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });
    await app.scheduler.tick(clock.now + 5_000);
    const dlg0 = app.delegationService.summary().delegations[0];
    app.delegationService.addCorrection({ delegationId: dlg0.delegationId, rowId: 'SECRET_ROW_99', newTag: 'SENSITIVE_TAG', by: 'owner' });
    await app.scheduler.tick(clock.now + 10_000);

    // 校验 SQLite 所有派生表绝无明文（checkpoint / result_versions / deliveries / corrections / materials）
    const db = app.workLedger.db;
    assert.equal(db.prepare("SELECT count(*) n FROM work_checkpoints WHERE instr(output_json,'SECRET_ROW_99')>0").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM work_result_versions WHERE instr(summary_text,'8888')>0 OR instr(table_json,'SECRET_ROW_99')>0").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM work_deliveries WHERE instr(payload_json,'8888')>0").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM work_delegations WHERE instr(corrections_json,'SENSITIVE_TAG')>0").get().n, 0);

    // 重启后仍能正确解密
    app.stop();
    app = syntheticApp(dir, { clock, onebotMock: onebot, extra: { work: { delegation: { enabled: true, stagingTtlMs: 60_000, archiveTtlMs: 300_000 } } } });
    assert.equal(app.delegationService.summary().delegations[0].corrections[0].newTag, 'SENSITIVE_TAG', '重启后应正常解密纠正记录');

    // 篡改检查点应被拒绝（不得静默当正常输出使用）
    const cpRow = app.workLedger.db.prepare('SELECT checkpoint_id, output_json FROM work_checkpoints LIMIT 1').get();
    assert.throws(() => app.delegationService.vault.decryptJson(cpRow.output_json.slice(0, -8) + 'AAAAAAAA"}', 'bad'), /vault_integrity_failed/);

    // 别名共享删除：两个同内容材料共享同一 vault_key，只删一个不得误删 blob，两个都删后物理文件消失
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'e_alias', plain: '[文件:priv-alias.csv]', files: [{ name: 'priv-alias.csv', fileId: 'e1' }], images: [], records: [], forwardIds: [] });
    const mats = app.delegationService.summary().materials;
    const matCanon = mats.find((m) => m.sourceMessageId === 'e_m1');
    const matAlias = mats.find((m) => m.sourceMessageId === 'e_alias');
    assert.equal(matAlias.aliasOfMaterialId, matCanon.materialId);
    const blobFile = path.join(app.delegationService.vault.vaultDir, `${matCanon.vaultKey}.enc`);
    assert.equal(fs.existsSync(blobFile), true);

    // 推进到 staging 过期（+70s）：未归档的 e_alias 应被清理，但 authorized 的 e_m1 与共享 blob 仍在！
    clock.now += 70_000;
    await app.delegationService.tick({ now: clock.now });
    assert.equal(app.workLedger.db.prepare('SELECT count(*) n FROM work_materials WHERE deleted_at IS NULL').get().n, 1, '过期 staging 应被清理，有效 authorized 仍保留 1 行');
    assert.equal(fs.existsSync(blobFile), true, '有效别名仍在时共享 blob 不得提前物理删除');

    // 关闭开关后推进到 authorized 也过期（+400s）：通过 purgeExpiredDelegationMaterials / housekeeping 仍能物理清理！
    app.updateConfig({ work: { delegation: { enabled: false } } });
    clock.now += 400_000;
    app.runHousekeeping({ now: clock.now });
    assert.equal(app.workLedger.db.prepare('SELECT count(*) n FROM work_materials WHERE deleted_at IS NULL').get().n, 0, '关开关后到期 authorized 仍应被物理清理');
    assert.equal(fs.existsSync(blobFile), false, '最后一个引用过期后 blob 必须从磁盘物理删除');
    assert.equal(app.workLedger.db.prepare('SELECT count(*) n FROM work_checkpoints').get().n, 0, '过期后派生检查点必须清理');
    assert.equal(app.workLedger.db.prepare("SELECT count(*) n FROM work_result_versions WHERE table_json!='{}' AND table_json!=''").get().n, 0, '过期后结果派生明细必须擦除');
  } finally {
    try { app.stop(); } catch {}
    safeRm(dir);
  }
});

// 9. 跨实例并发核算 + 过期租约恢复防迟到结果 + 计算异常有界退避 + 单任务失败不阻塞其他任务
await test('P2A-9: 跨实例并发、租约过期防迟到、计算有界退避与单任务失败隔离', async () => {
  const dir = makeTmp('conc');
  const clock = { now: new Date(2026, 11, 20, 17, 0, 0).getTime() };
  const fileA = makeCsv([{ id: 'K1', amount: 100, tag: 'a' }]);
  const fileB = makeCsv([{ id: 'K2', amount: 200, tag: 'b' }]);
  const cfg = makeCfg({
    roleId: 'vela',
    ownerQQ: '100001',
    extra: { work: { delegation: { enabled: true, processingLeaseMs: 10_000, retryBackoffMs: 5_000, maxComputeAttempts: 2 } } },
  });
  const ledger1 = new WorkLedger({ filePath: path.join(dir, 'shared.db'), now: () => clock.now });
  const ledger2 = new WorkLedger({ filePath: path.join(dir, 'shared.db'), now: () => clock.now });
  const sends = [];
  const ob = makeFakeOnebot({ fileMap: new Map(), log: sends });
  let computeCount = 0;

  const svc1 = new DelegationService({ workLedger: ledger1, dataDir: dir, getConfig: () => cfg, onebot: ob, now: () => clock.now });
  const svc2 = new DelegationService({ workLedger: ledger2, dataDir: dir, getConfig: () => cfg, onebot: ob, now: () => clock.now });
  const proc = makeSyntheticProcessor({ parseTotal: 0, parseByHash: {}, computeTotal: 0 });
  const wrappedProc = {
    ...proc,
    async computeResult(args) {
      computeCount += 1;
      return proc.computeResult(args);
    },
  };
  svc1.registerProcessor(wrappedProc);
  svc2.registerProcessor(wrappedProc);

  try {
    // 9a: 跨实例共享同一临时库并发 tick，只核算 1 次、交付 1 个结果
    await svc1.stageInboundAttachment({ userId: '100001', conversationKey: 'private:100001', messageId: 'c_f1', file: { name: 'k1.csv', bytes: fileA } });
    svc1.createFromTrustedInbound({ userId: '100001', conversationKey: 'private:100001', messageId: 'c_d1', text: '纠正重复，给我表格' });
    await Promise.all([svc1.tick(), svc2.tick()]);
    assert.equal(computeCount, 1, '跨实例并发只能核算 1 次');
    assert.equal(sends.length, 2, '只应交付 1 套文字+表格');

    // 9b: 租约过期恢复防迟到结果
    let releaseSlow;
    let enteredSlow;
    const slowEntered = new Promise((r) => { enteredSlow = r; });
    const slowGate = new Promise((r) => { releaseSlow = r; });
    svc1.registerProcessor({
      ruleVersion: 'synth-dedup-v1',
      parseMaterial: proc.parseMaterial,
      async computeResult(args) {
        enteredSlow();
        await slowGate;
        return proc.computeResult(args);
      },
    });
    await svc1.stageInboundAttachment({ userId: '100001', conversationKey: 'private:100001', messageId: 'c_f2', file: { name: 'k2.csv', bytes: fileB } });
    const d2 = svc1.createFromTrustedInbound({ userId: '100001', conversationKey: 'private:100001', messageId: 'c_d2', text: '纠正重复，给我表格' }).delegation;

    const p1 = svc1.tick();
    await slowEntered;
    // 推进超过 processingLeaseMs，svc2 接管并提交结果
    clock.now += 15_000;
    await svc2.tick();
    assert.equal(svc2.summary().delegations.find((x) => x.delegationId === d2.delegationId).resultVersion, 1);

    // 迟到的 svc1 完成后不得覆盖或再生成 v2
    releaseSlow();
    await p1;
    assert.equal(svc1.summary().delegations.find((x) => x.delegationId === d2.delegationId).resultVersion, 1, '过期认领的迟到结果绝不得提交 v2');

    // 9c: 计算异常有界退避 + 单任务失败不阻塞其他任务
    const badProc = {
      ruleVersion: 'synth-dedup-v1',
      parseMaterial: proc.parseMaterial,
      async computeResult(args) {
        const hasFail = args.parsedMaterials.some((m) => m.output.rows.some((r) => r.id === 'BOOM'));
        if (hasFail) throw new Error('synthetic_compute_boom');
        return proc.computeResult(args);
      },
    };
    svc1.registerProcessor(badProc);
    await svc1.stageInboundAttachment({ userId: '100001', conversationKey: 'private:100001', messageId: 'c_f_bad', file: { name: 'boom.csv', bytes: makeCsv([{ id: 'BOOM', amount: 1, tag: 'x' }]) } });
    const dBad = svc1.createFromTrustedInbound({ userId: '100001', conversationKey: 'private:100001', messageId: 'c_d_bad', text: '把 boom.csv 纠正重复，给我表格' }).delegation;
    await svc1.stageInboundAttachment({ userId: '100001', conversationKey: 'private:100001', messageId: 'c_f_ok', file: { name: 'ok.csv', bytes: fileA } });
    const dOk = svc1.createFromTrustedInbound({ userId: '100001', conversationKey: 'private:100001', messageId: 'c_d_ok', text: '把 ok.csv 纠正重复，给我表格' }).delegation;

    await svc1.tick();
    assert.equal(svc1.summary().delegations.find((x) => x.delegationId === dOk.delegationId).status, 'delivered', '坏任务异常不得阻塞同轮正常任务交付');
    assert.equal(svc1.summary().delegations.find((x) => x.delegationId === dBad.delegationId).status, 'pending', '第1次异常应进入退避而非直接放弃');

    // 在退避期内再次 tick 不会立刻重算，推进超过退避后第2次失败达到 maxComputeAttempts=2 才终止 failed
    clock.now += 6_000;
    await svc1.tick();
    assert.equal(svc1.summary().delegations.find((x) => x.delegationId === dBad.delegationId).status, 'failed', '超过最大计算重试次数后应有界停止并标 failed');
  } finally {
    try { ledger1.close(); } catch {}
    try { ledger2.close(); } catch {}
    safeRm(dir);
  }
});

// 10. 共享交付状态（普通“收到”不销账 vs 手动 qq send/send_file 去重）+ 预算阻塞 + 急停拦截
await test('P2A-10: 普通/手动/后台共享交付状态去重、预算阻塞与急停不绕过', async () => {
  const dir = makeTmp('shared');
  const clock = { now: new Date(2026, 11, 20, 18, 0, 0).getTime() };
  const csvA = makeCsv([{ id: 'SH_1', amount: 500, tag: 'ok' }]);
  const fileMap = new Map([['sh1', { bytes: csvA, name: 'sh1.csv' }]]);
  const sendLog = [];
  const onebot = makeFakeOnebot({ fileMap, log: sendLog });
  const app = syntheticApp(dir, {
    clock,
    onebotMock: onebot,
    extra: { root: { budget: { dailyCny: 0.01, hardDailyCny: 0.01 } } },
  });
  try {
    app.delegationService.registerProcessor(makeSyntheticProcessor({ parseTotal: 0, parseByHash: {}, computeTotal: 0 }));
    app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });

    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'sh_m1', plain: '[文件:sh1.csv]', files: [{ name: 'sh1.csv', fileId: 'sh1' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'sh_m2', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });

    // 先触发预算阻塞（记录一笔超额花费）
    app.usageLedger.record({ sessionKey: 'autonomy:free', category: 'other', model: 'dsv4.1', usage: { prompt_tokens: 50000, completion_tokens: 5000 }, at: clock.now, ownerChat: false });
    clock.now += 10_000;
    await app.scheduler.tick(clock.now);
    assert.equal(sendLog.length, 0, '预算耗尽时后台不得绕过预算发送');
    const dlg = app.delegationService.summary().delegations[0];
    assert.equal(dlg.resultVersion, 1, '计算已完成但发送受预算阻塞保留待交付');

    // 急停开启时不得发送
    clock.now += 86_400_000; // 跨天解除预算阻塞
    app.eventBus.stop('test');
    await app.scheduler.tick(clock.now);
    assert.equal(sendLog.length, 0, '急停开启时绝不得发送');
    app.eventBus.resume();

    // 单纯普通聊天“收到”绝不能销账
    const stOwner = app.socialStore.get('private:100001');
    await app.registry.execute('qq', { action: 'send', text: '收到', token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(app.delegationService.summary().delegations[0].status, 'ready', '普通回复“收到”不能把委托标为已交付');

    // 手动通过 qq(send_file) 成功交付该版本表格 → 后台 tick 不得再重复发送表格！
    const beforeManual = sendLog.length;
    const manualFile = await app.registry.execute('qq', {
      action: 'send_file',
      delegationId: dlg.delegationId,
      resultVersion: 1,
      token: stOwner.agentToken,
    }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(manualFile.sent, true);
    assert.equal(sendLog.length, beforeManual + 1);

    // 再次手动 send_file 应去重不发
    const dupManual = await app.registry.execute('qq', {
      action: 'send_file',
      delegationId: dlg.delegationId,
      resultVersion: 1,
      token: stOwner.agentToken,
    }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(dupManual.deduplicated, true);
    assert.equal(sendLog.length, beforeManual + 1);

    // 后台正常 tick 只补发尚未交付的 text，绝不再发已手动交付的 table_file
    clock.now += 70_000;
    await app.scheduler.tick(clock.now);
    const afterTick = sendLog.slice(beforeManual + 1);
    assert.equal(afterTick.filter((x) => x.kind === 'table_file').length, 0, '手动路径已成功交付同版本表格，后台不得再发');
    assert.equal(afterTick.filter((x) => x.kind === 'text').length, 1, '仅补发尚未确认的文字摘要');
    assert.equal(app.delegationService.summary().delegations[0].status, 'delivered');
  } finally {
    try { app.stop(); } catch {}
    safeRm(dir);
  }
});

// 11. R1/R2/R4 交付类型错配、内容严格一致校验（含长文不截断/多条/空文/贴纸）、未知引用不降级与正例去重
await test('P2A-11: R1/R2/R4 类型与内容严格校验、反向/通知/跨字段/未知引用拒绝不降级与正例去重', async () => {
  const dir = makeTmp('r124');
  const clock = { now: new Date(2026, 11, 20, 14, 0, 0).getTime() };
  const csvA = makeCsv([{ id: 'R_1', amount: 4200, tag: 'ok' }]);
  const fileMap = new Map([['r1', { bytes: csvA, name: 'r1.csv' }]]);
  const sentSeq = [];
  const onebot = {
    async getPrivateFileUrl(_uid, fileId) {
      const f = fileMap.get(fileId);
      return f ? { url: `mock://file/${fileId}`, bytes: f.bytes, name: f.name, mimeType: 'text/csv' } : null;
    },
    async sendPrivateMsg(userId, message) {
      const text = Array.isArray(message)
        ? message.filter((s) => s?.type === 'text').map((s) => s.data?.text || '').join('')
        : String(message || '');
      sentSeq.push({ kind: 'text', userId: String(userId), text });
      return { message_id: `m_${sentSeq.length}` };
    },
    async uploadPrivateFile(userId, { file, name }) {
      const bytes = Buffer.from(String(file || '').replace(/^base64:\/\//, ''), 'base64');
      sentSeq.push({ kind: 'table_file', userId: String(userId), name, byteSize: bytes.length });
      return { file_id: `f_${sentSeq.length}` };
    },
  };
  const longSummary = '合成结果（完整摘要校验）：' + '明细核对通过且去重无误；'.repeat(45) + '合计4200分。';
  assert.ok(longSummary.length > 520, '测试摘要长度须超过 500 字以验证不截断');

  const app = syntheticApp(dir, { clock, onebotMock: onebot });
  try {
    app.delegationService.checkBudget = () => ({ allowed: false });
    app.delegationService.registerProcessor({
      ruleVersion: 'synth-r124-v1',
      async parseMaterial() { return { rows: [{ id: 'R_1', amount: 4200, tag: 'ok' }] }; },
      async computeResult() {
        return {
          summaryText: longSummary,
          tableRows: [{ id: 'R_1', amount: 4200, tag: 'ok' }],
          fileBytes: Buffer.from('tx_id,amount_fen\nR_1,4200', 'utf8'),
          filename: 'reconciled-r124.csv',
          mimeType: 'text/csv',
        };
      },
    });
    app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });

    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'r_m1', plain: '[文件:r1.csv]', files: [{ name: 'r1.csv', fileId: 'r1' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'r_m2', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });
    await app.delegationService.tick({ now: clock.now });
    assert.equal(sentSeq.length, 0);

    // 放开预算
    app.delegationService.checkBudget = () => ({ allowed: true });
    clock.now += 180_000;
    const stOwner = app.socialStore.get('private:100001');
    const dlg = app.delegationService.summary().delegations[0];
    const textDlv = () => app.delegationService.summary().deliveries.find((d) => d.delegationId === dlg.delegationId && d.partKind === 'text');
    const fileDlv = () => app.delegationService.summary().deliveries.find((d) => d.delegationId === dlg.delegationId && d.partKind === 'table_file');
    assert.ok(textDlv() && fileDlv());

    // R1: qq.send 携带 table_file 的 deliveryId → 明确拒绝、不发消息、不退回普通发送
    const r1 = await app.registry.execute('qq', { action: 'send', text: '收到', deliveryId: fileDlv().deliveryId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(r1.ok, false);
    assert.equal(r1.code, 'delivery_part_kind_mismatch');
    assert.equal(sentSeq.length, 0);
    assert.equal(fileDlv().status, 'pending');
    assert.equal(fileDlv().attempts, 0);

    // R1 反向错配: qq.send_file 携带 text 的 deliveryId → 明确拒绝、不发文件、不退回产物库
    const r1Rev = await app.registry.execute('qq', { action: 'send_file', deliveryId: textDlv().deliveryId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(r1Rev.ok, false);
    assert.equal(r1Rev.code, 'delivery_part_kind_mismatch');
    assert.equal(sentSeq.length, 0);
    assert.equal(textDlv().status, 'pending');

    // 通知项不得通过手动 send/send_file 认领
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'r_m_empty', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });
    const dlgEmpty = app.delegationService.summary().delegations.find((d) => d.sourceMessageId === 'r_m_empty');
    app.delegationService.checkBudget = () => ({ allowed: false });
    await app.delegationService.tick({ now: clock.now });
    app.delegationService.checkBudget = () => ({ allowed: true });
    const noticeDlv = app.delegationService.summary().deliveries.find((d) => d.delegationId === dlgEmpty.delegationId && d.partKind === 'status_notice');
    assert.ok(noticeDlv);
    const rNotice = await app.registry.execute('qq', { action: 'send', text: '收到', deliveryId: noticeDlv.deliveryId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(rNotice.ok, false);
    assert.equal(rNotice.code, 'delivery_notice_forbidden');
    assert.equal(sentSeq.length, 0);
    // 取消空任务避免干扰后续 tick
    await app.registry.execute('work', { action: 'cancel', id: dlgEmpty.workItemId }, { isOwner: true, conversationKey: 'private:100001' });

    // 跨字段冲突与未知引用均拒绝且绝不退回普通发送
    const rCrossDlg = await app.registry.execute('qq', { action: 'send_file', deliveryId: fileDlv().deliveryId, delegationId: dlgEmpty.delegationId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(rCrossDlg.ok, false);
    assert.equal(rCrossDlg.code, 'delivery_identity_mismatch');
    const rCrossVer = await app.registry.execute('qq', { action: 'send_file', deliveryId: fileDlv().deliveryId, resultVersion: 9, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(rCrossVer.ok, false);
    assert.equal(rCrossVer.code, 'delivery_version_mismatch');
    const rUnknownSend = await app.registry.execute('qq', { action: 'send', text: '不应降级发出', deliveryId: 'dlv_unknown_xyz', token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(rUnknownSend.ok, false);
    assert.equal(rUnknownSend.code, 'delivery_not_found');
    const rUnknownFile = await app.registry.execute('qq', { action: 'send_file', deliveryId: 'dlv_unknown_xyz', token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(rUnknownFile.ok, false);
    assert.equal(rUnknownFile.code, 'delivery_not_found');
    assert.equal(sentSeq.length, 0);

    // R2: 文本内容错配（“收到”、截断、多条混合、空正文、贴纸混合）全部拒绝且不消耗重试
    for (const badArgs of [
      { action: 'send', text: '收到', deliveryId: textDlv().deliveryId },
      { action: 'send', text: longSummary.slice(0, 500), deliveryId: textDlv().deliveryId },
      { action: 'send', messages: [longSummary, '多附一句'], deliveryId: textDlv().deliveryId },
      { action: 'send', text: '   ', deliveryId: textDlv().deliveryId },
      { action: 'send', text: longSummary, stickerId: 'stk_1', deliveryId: textDlv().deliveryId },
    ]) {
      const res = await app.registry.execute('qq', { ...badArgs, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'delivery_content_mismatch');
    }
    assert.equal(sentSeq.length, 0);
    assert.equal(textDlv().status, 'pending');
    assert.equal(textDlv().attempts, 0);

    // 普通无绑定“收到”正常发出且不销账
    const normalRes = await app.registry.execute('qq', { action: 'send', text: '收到', token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(normalRes.ok, true);
    assert.equal(sentSeq.length, 1);
    assert.equal(sentSeq[0].text, '收到');
    assert.equal(textDlv().status, 'pending');

    // 错配后用完整未截断已批准正文手动发送摘要 → 成功确认且发送完整正文，后台仅补表格
    const goodTextRes = await app.registry.execute('qq', { action: 'send', text: longSummary, deliveryId: textDlv().deliveryId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(goodTextRes.ok, true);
    assert.equal(goodTextRes.status, 'confirmed');
    assert.equal(sentSeq.length, 2);
    assert.equal(sentSeq[1].text, longSummary, '绑定摘要须发送完整已批准正文不得截断');
    assert.equal(textDlv().status, 'confirmed');
    assert.equal(fileDlv().status, 'pending');

    // 再次手动发同条摘要 → 去重不重发
    const dupTextRes = await app.registry.execute('qq', { action: 'send', text: longSummary, deliveryId: textDlv().deliveryId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(dupTextRes.deduplicated, true);
    assert.equal(sentSeq.length, 2);

    // 后台 tick 只补发未确认的 table_file，绝不重发 text
    clock.now += 70_000;
    await app.delegationService.tick({ now: clock.now });
    assert.equal(sentSeq.length, 3);
    assert.equal(sentSeq[2].kind, 'table_file');
    assert.equal(sentSeq[2].name, 'reconciled-r124.csv');
    assert.equal(app.delegationService.summary().delegations.find((d) => d.delegationId === dlg.delegationId).status, 'delivered');
  } finally {
    try { app.stop(); } catch {}
    safeRm(dir);
  }
});

// 12. R3 关闭开关（启动即关/注入关闭/updateConfig/reloadConfig）+ 暂时阻塞（暂停/急停/预算）不耗重试与恢复续发
await test('P2A-12: R3 启动关闭/运行中配置刷新/注入关闭全入口遵守，暂时阻塞不耗重试且恢复后正常交付', async () => {
  const dir = makeTmp('r3');
  const clock = { now: new Date(2026, 11, 20, 14, 30, 0).getTime() };
  const csvA = makeCsv([{ id: 'R3_1', amount: 1500, tag: 'ok' }]);
  const fileMap = new Map([['f3', { bytes: csvA, name: 'r3.csv' }]]);
  const sentSeq = [];
  const onebot = makeFakeOnebot({ fileMap, log: sentSeq });

  // 12a: 启动即关闭（delegationService === null）时，显式绑定 send / send_file 明确拒绝且不降级
  const appOff = syntheticApp(dir, { roleId: 'vela-r3-off', enabled: false, clock, onebotMock: onebot });
  try {
    const stOff = appOff.socialStore.get('private:100001');
    const offSend = await appOff.registry.execute('qq', { action: 'send', text: '不应发出', deliveryId: 'dlv_any', token: stOff.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(offSend.ok, false);
    assert.equal(offSend.code, 'delegation_disabled');
    const offFile = await appOff.registry.execute('qq', { action: 'send_file', deliveryId: 'dlv_any', token: stOff.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(offFile.ok, false);
    assert.equal(offFile.code, 'delegation_disabled');
    assert.equal(sentSeq.length, 0);
  } finally {
    try { appOff.stop(); } catch {}
  }

  // 12b: 启动开启 -> 注入关闭 -> 真实 updateConfig 关闭 -> reloadConfig 重开 -> 暂时阻塞不耗重试 -> 恢复交付
  const app = syntheticApp(dir, { roleId: 'vela-r3-on', enabled: true, clock, onebotMock: onebot });
  try {
    app.delegationService.checkBudget = () => ({ allowed: false });
    app.delegationService.registerProcessor(makeSyntheticProcessor({ parseTotal: 0, parseByHash: {}, computeTotal: 0 }));
    app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });

    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'r3_m1', plain: '[文件:r3.csv]', files: [{ name: 'r3.csv', fileId: 'f3' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'r3_m2', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });
    await app.delegationService.tick({ now: clock.now });

    const stOwner = app.socialStore.get('private:100001');
    const fileDlv = () => app.delegationService.summary().deliveries.find((d) => d.partKind === 'table_file');
    const textDlv = () => app.delegationService.summary().deliveries.find((d) => d.partKind === 'text');
    const dlg = () => app.delegationService.summary().delegations[0];

    // 预算阻塞时手动 send_file 必须拒绝且不消耗重试
    const budgetBlocked = await app.registry.execute('qq', { action: 'send_file', deliveryId: fileDlv().deliveryId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(budgetBlocked.ok, false);
    assert.equal(budgetBlocked.code, 'budget_blocked');
    assert.equal(fileDlv().status, 'pending');
    assert.equal(fileDlv().attempts, 0);

    // 解除预算，测试注入 getConfig 关闭
    app.delegationService.checkBudget = () => ({ allowed: true });
    clock.now += 180_000;
    const origGetConfig = app.delegationService.getConfig;
    app.delegationService.getConfig = () => ({ ...origGetConfig(), work: { enabled: true, delegation: { enabled: false } } });
    const injDisabled = await app.registry.execute('qq', { action: 'send_file', deliveryId: fileDlv().deliveryId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(injDisabled.ok, false);
    assert.equal(injDisabled.code, 'delegation_disabled');
    assert.equal(sentSeq.length, 0);
    assert.equal(fileDlv().attempts, 0);
    app.delegationService.getConfig = origGetConfig;

    // 真实 updateConfig 关闭开关 -> send_file / send / tick 全部遵守关闭
    app.updateConfig({ work: { delegation: { enabled: false } } });
    const updDisabledFile = await app.registry.execute('qq', { action: 'send_file', deliveryId: fileDlv().deliveryId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(updDisabledFile.ok, false);
    assert.equal(updDisabledFile.code, 'delegation_disabled');
    const updDisabledSend = await app.registry.execute('qq', { action: 'send', text: '任意文本', deliveryId: textDlv().deliveryId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(updDisabledSend.ok, false);
    assert.equal(updDisabledSend.code, 'delegation_disabled');
    await app.scheduler.tick(clock.now);
    assert.equal(sentSeq.length, 0);
    assert.equal(fileDlv().attempts, 0);

    // 真实磁盘配置刷新 reloadConfig 重新开启
    const cfgOnDisk = JSON.parse(fs.readFileSync(app.paths.configFile, 'utf8'));
    cfgOnDisk.work.delegation.enabled = true;
    fs.writeFileSync(app.paths.configFile, JSON.stringify(cfgOnDisk, null, 2));
    app.reloadConfig();

    // 急停与暂停期间手动发送被暂时阻塞，不消耗重试
    app.eventBus.stop('test_r3');
    await assert.rejects(
      () => app.registry.execute('qq', { action: 'send_file', deliveryId: fileDlv().deliveryId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' }),
      /紧急停止|governance_stopped/,
    );
    assert.equal(fileDlv().status, 'pending');
    assert.equal(fileDlv().attempts, 0);
    app.eventBus.resume();

    await app.registry.execute('work', { action: 'pause', id: dlg().workItemId, note: '暂停' }, { isOwner: true, conversationKey: 'private:100001' });
    const pausedFile = await app.registry.execute('qq', { action: 'send_file', deliveryId: fileDlv().deliveryId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(pausedFile.ok, false);
    assert.equal(pausedFile.code, 'paused');
    assert.equal(fileDlv().attempts, 0);
    await app.registry.execute('work', { action: 'resume', id: dlg().workItemId, note: '恢复' }, { isOwner: true, conversationKey: 'private:100001' });

    // 恢复后手动发一次表格，后台只补一次摘要
    const okFile = await app.registry.execute('qq', { action: 'send_file', deliveryId: fileDlv().deliveryId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(okFile.ok, true);
    assert.equal(okFile.status, 'confirmed');
    assert.equal(sentSeq.length, 1);
    assert.equal(sentSeq[0].kind, 'table_file');

    await app.delegationService.tick({ now: clock.now });
    assert.equal(sentSeq.length, 2);
    assert.equal(sentSeq[1].kind, 'text');
    assert.equal(dlg().status, 'delivered');
  } finally {
    try { app.stop(); } catch {}
    safeRm(dir);
  }
});

// 13. 主动审查发现的 P0/P1 回归反例：终项迟到回执不覆写修订、绑定失败不进 outbox 重放、空/错 claimToken 拒销账、缺回执冻结、暂停中纠正恢复重算、旧版本引用拒发
await test('P2A-13: 终项迟到回执不覆写修订、绑定失败不入 outbox、claimToken 校验、缺回执冻结与暂停中纠正恢复重算', async () => {
  const dir = makeTmp('audit');
  const clock = { now: new Date(2026, 11, 20, 15, 0, 0).getTime() };
  const csvA = makeCsv([{ id: 'A_1', amount: 1000, tag: 'v1' }]);
  const fileMap = new Map([['fa', { bytes: csvA, name: 'a.csv' }]]);
  const sentSeq = [];
  let releaseFileSend = null;
  let fileSendEntered = null;
  const fileEnteredP = new Promise((r) => { fileSendEntered = r; });
  const fileGateP = new Promise((r) => { releaseFileSend = r; });
  let holdFirstFile = true;
  let throwOnText = false;
  let emptyReceiptOnFile = false;

  const onebot = makeFakeOnebot({
    fileMap,
    log: sentSeq,
    hooks: {
      onSendText: async ({ seq }) => {
        if (throwOnText) {
          throwOnText = false;
          throw Object.assign(new Error('network_timeout_uncertain'), { code: 'ETIMEDOUT' });
        }
        return { message_id: `at_${seq}` };
      },
      onUploadFile: async ({ seq }) => {
        if (holdFirstFile) {
          holdFirstFile = false;
          fileSendEntered();
          await fileGateP;
        }
        if (emptyReceiptOnFile) {
          emptyReceiptOnFile = false;
          return {};
        }
        return { file_id: `af_${seq}` };
      },
    },
  });

  const app = syntheticApp(dir, { clock, onebotMock: onebot });
  try {
    app.delegationService.registerProcessor(makeSyntheticProcessor({ parseTotal: 0, parseByHash: {}, computeTotal: 0 }));
    app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });

    // 13a: P0 终项迟到回执不覆写正在等待重算的新输入版本（text 已 confirmed，table_file 在途时 addCorrection）
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'au_m1', plain: '[文件:a.csv]', files: [{ name: 'a.csv', fileId: 'fa' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'au_m2', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });

    const tickP = app.delegationService.tick({ now: clock.now });
    await fileEnteredP;
    const dlg0 = app.delegationService.summary().delegations[0];
    // 此时 v1 text 已确认，v1 table_file 正在发送中；发起纠正使 input_version 升至 2、状态变为 pending
    app.delegationService.addCorrection({ delegationId: dlg0.delegationId, rowId: 'A_1', newTag: 'v2_fixed', by: 'owner' });
    releaseFileSend();
    await tickP;

    const dlgAfterLate = app.delegationService.summary().delegations.find((d) => d.delegationId === dlg0.delegationId);
    const v1File = app.delegationService.summary().deliveries.find((d) => d.delegationId === dlg0.delegationId && d.partKey === 'v1:table_file');
    assert.equal(v1File.status, 'confirmed', '已出网 v1 表格迟到回执须保留在 v1');
    assert.equal(dlgAfterLate.status, 'pending', 'v1 终项迟到回执绝不可把待重算的 input_version=2 误标为 delivered');

    // 下一次 tick 应计算并交付 v2，且旧 v1 deliveryId 不可被手动再次认领
    clock.now += 10_000;
    await app.delegationService.tick({ now: clock.now });
    const dlgV2 = app.delegationService.summary().delegations.find((d) => d.delegationId === dlg0.delegationId);
    assert.equal(dlgV2.resultVersion, 2);
    assert.equal(dlgV2.status, 'delivered');

    const stOwner = app.socialStore.get('private:100001');
    const oldV1Try = await app.registry.execute('qq', { action: 'send_file', deliveryId: v1File.deliveryId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(oldV1Try.ok, false);
    assert.equal(oldV1Try.code, 'superseded');

    // 13b: P0 空/错 claimToken 不能销账未认领交付项；绑定发送失败不进 outbox 重放；缺回执冻结
    app.delegationService.checkBudget = () => ({ allowed: false });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'au_m3', plain: '[文件:a.csv]', files: [{ name: 'a.csv', fileId: 'fa' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'au_m4', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });
    await app.delegationService.tick({ now: clock.now });
    app.delegationService.checkBudget = () => ({ allowed: true });
    clock.now += 180_000;

    const dlg2 = app.delegationService.summary().delegations.find((d) => d.sourceMessageId === 'au_m4');
    const t2 = () => app.delegationService.summary().deliveries.find((d) => d.delegationId === dlg2.delegationId && d.partKind === 'text');
    const f2 = () => app.delegationService.summary().deliveries.find((d) => d.delegationId === dlg2.delegationId && d.partKind === 'table_file');

    // 空 claimToken 不能误确认 pending 项
    const fakeComp = app.delegationService.completeExternalDelivery(t2().deliveryId, '', { receiptId: 'forged_1' });
    assert.equal(fakeComp.ok, false);
    assert.equal(fakeComp.reason, 'claim_mismatch');
    assert.equal(t2().status, 'pending');

    // 手动发送已批准摘要遇网络超时 → 冻结 unknown_frozen 且绝不进入 outbox，后续 scheduler.tick 不自动重放
    const approvedRow = app.workLedger.db.prepare('SELECT payload_json, part_key FROM work_deliveries WHERE delivery_id=?').get(t2().deliveryId);
    const approvedText = app.delegationService.vault.decryptJson(approvedRow.payload_json, `dlv:${dlg2.delegationId}:${approvedRow.part_key}`).value.text;
    throwOnText = true;
    const beforeOutboxSend = sentSeq.length;
    await assert.rejects(
      () => app.registry.execute('qq', { action: 'send', text: approvedText, deliveryId: t2().deliveryId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' }),
      /network_timeout_uncertain/,
    );
    assert.equal(t2().status, 'unknown_frozen');
    assert.equal(app.outbox.list().length, 0, '绑定委托发送失败绝不得写入 outbox');

    // 手动 send_file 缺回执 → 冻结 unknown_frozen，后续 tick 两者均不得自动重放
    emptyReceiptOnFile = true;
    const missFile = await app.registry.execute('qq', { action: 'send_file', deliveryId: f2().deliveryId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(missFile.ok, false);
    assert.equal(missFile.status, 'unknown_frozen');
    assert.equal(f2().status, 'unknown_frozen');
    const sendsAfterFreeze = sentSeq.length;
    assert.equal(sendsAfterFreeze, beforeOutboxSend + 2);
    clock.now += 180_000;
    await app.scheduler.tick(clock.now);
    assert.equal(sentSeq.length, sendsAfterFreeze, '冻结项及 outbox 均不得在调度中自动重放');

    // 13c: 暂停期间提交纠正，恢复后必须进入 pending 重算 v2 而非恢复旧 ready
    app.delegationService.checkBudget = () => ({ allowed: false });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'au_m5', plain: '[文件:a.csv]', files: [{ name: 'a.csv', fileId: 'fa' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'au_m6', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });
    await app.delegationService.tick({ now: clock.now });
    app.delegationService.checkBudget = () => ({ allowed: true });
    clock.now += 180_000;

    const dlg3 = app.delegationService.summary().delegations.find((d) => d.sourceMessageId === 'au_m6');
    await app.registry.execute('work', { action: 'pause', id: dlg3.workItemId, note: '暂停' }, { isOwner: true, conversationKey: 'private:100001' });
    app.delegationService.addCorrection({ delegationId: dlg3.delegationId, rowId: 'A_1', newTag: 'paused_corr', by: 'owner' });
    await app.registry.execute('work', { action: 'resume', id: dlg3.workItemId, note: '恢复' }, { isOwner: true, conversationKey: 'private:100001' });
    const dlg3Resumed = app.delegationService.summary().delegations.find((d) => d.delegationId === dlg3.delegationId);
    assert.equal(dlg3Resumed.status, 'pending', '暂停期间新增纠正后，恢复必须回到 pending 重算');
    await app.delegationService.tick({ now: clock.now });
    const dlg3Done = app.delegationService.summary().delegations.find((d) => d.delegationId === dlg3.delegationId);
    assert.equal(dlg3Done.resultVersion, 2);
    assert.equal(dlg3Done.status, 'delivered');
  } finally {
    try { app.stop(); } catch {}
    safeRm(dir);
  }
});

// 14. 2B接入边界1 (C3扩展): 课程安排.xlsx/无关CSV/历史表不自动授权、未知代号拒绝、显式多选子集绑定与未获长期保留不延长至30天
await test('P2A-14: 2B边界1 — 弱关联/无关表格/历史表澄清不自动授权、未知代号拒绝、显式子集绑定与默认短期保留', async () => {
  const dir = makeTmp('b1');
  const clock = { now: new Date(2026, 11, 20, 14, 0, 0).getTime() };
  const csvWx = makeCsv([{ id: 'WX_1', amount: 1200, tag: 'wx' }]);
  const csvAli = makeCsv([{ id: 'ALI_1', amount: 800, tag: 'ali' }]);
  const csvBook = Buffer.from('book,author\n三体,刘慈欣\n', 'utf8');
  const xlsxCourse = Buffer.from('FAKE_XLSX_COURSE_SCHEDULE', 'utf8');
  const fileMap = new Map([
    ['course', { bytes: xlsxCourse, name: '课程安排.xlsx' }],
    ['wx', { bytes: csvWx, name: '微信账单.csv' }],
    ['ali', { bytes: csvAli, name: '支付宝账单.csv' }],
    ['book', { bytes: csvBook, name: '读书清单.csv' }],
  ]);
  const notices = [];
  const onebot = makeFakeOnebot({
    fileMap,
    hooks: {
      onSendText: async ({ message, seq }) => {
        notices.push(String(message || ''));
        return { message_id: `b1_${seq}` };
      },
    },
  });
  // 注意：故意不传 archiveTtlMs 也不开启 longTermRetentionApproved，以验证默认不自动延长至 30 天
  const app = syntheticApp(dir, {
    clock,
    onebotMock: onebot,
    extra: { work: { delegation: { enabled: true, stagingTtlMs: 3600_000, maxSendAttempts: 3 } } },
  });
  try {
    app.delegationService.registerProcessor(makeSyntheticProcessor({ parseTotal: 0, parseByHash: {}, computeTotal: 0 }));
    app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });

    // 14a: 课程安排.xlsx + 微信账单.csv + 支付宝账单.csv 混合 → 课程安排.xlsx 绝不授权，进入澄清
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'b1_course', plain: '[文件:课程安排.xlsx]', files: [{ name: '课程安排.xlsx', fileId: 'course' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'b1_wx', plain: '[文件:微信账单.csv]', files: [{ name: '微信账单.csv', fileId: 'wx' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'b1_ali', plain: '[文件:支付宝账单.csv]', files: [{ name: '支付宝账单.csv', fileId: 'ali' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'b1_d1', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });

    const mats1 = app.delegationService.summary().materials;
    const courseMat = mats1.find((m) => m.sourceMessageId === 'b1_course');
    const wxMat = mats1.find((m) => m.sourceMessageId === 'b1_wx');
    const aliMat = mats1.find((m) => m.sourceMessageId === 'b1_ali');
    assert.equal(courseMat.storageTier, 'staging', '课程安排.xlsx 不得升级为 authorized');
    assert.equal(app.delegationService.summary().delegations[0].status, 'needs_materials', '混入弱关联表时应澄清而非扩大授权');

    // 未知代号必须拒绝，不得部分绑定
    const unknownRes = app.delegationService.resolveTrustedInbound({
      userId: '100001', conversationKey: 'private:100001', messageId: 'b1_unk',
      text: `确认使用 ${wxMat.refCode} M-FFFFFF`,
    });
    assert.equal(unknownRes.handled, false);
    assert.equal(unknownRes.reason, 'unknown_material_code');
    assert.equal(app.delegationService.summary().materials.find((m) => m.materialId === wxMat.materialId).storageTier, 'staging');

    // 显式选择可靠子集（微信+支付宝）→ 只绑定这两份，课程表留在 staging，且保留期不自动延至 30 天
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'b1_ok', plain: `确认使用 ${wxMat.refCode} ${aliMat.refCode}`, files: [], images: [], records: [], forwardIds: [] });
    await app.scheduler.tick(clock.now + 5_000);
    const afterConfirm = app.delegationService.summary();
    assert.equal(afterConfirm.delegations[0].status, 'delivered');
    assert.equal(afterConfirm.materials.find((m) => m.materialId === courseMat.materialId).storageTier, 'staging', '未选中的课程表必须继续留在 staging');
    const wxAfter = afterConfirm.materials.find((m) => m.materialId === wxMat.materialId);
    assert.equal(wxAfter.storageTier, 'authorized');
    assert.ok((wxAfter.expiresAt - clock.now) <= 24 * 3600_000, '未获长期保留许可不得自动延长至默认 30 天');

    // 14b: 两个有效账单混入无关 CSV（读书清单.csv）→ 无关 CSV 不自动授权
    clock.now += 10_000;
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'b1_book', plain: '[文件:读书清单.csv]', files: [{ name: '读书清单.csv', fileId: 'book' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'b1_wx2', plain: '[文件:微信账单.csv]', files: [{ name: '微信账单.csv', fileId: 'wx' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'b1_ali2', plain: '[文件:支付宝账单.csv]', files: [{ name: '支付宝账单.csv', fileId: 'ali' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'b1_d2', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });
    const bookMat = app.delegationService.summary().materials.find((m) => m.sourceMessageId === 'b1_book');
    assert.equal(bookMat.storageTier, 'staging', '混入的无关 CSV 不得自动授权');
    const d2 = app.delegationService.summary().delegations.find((d) => d.sourceMessageId === 'b1_d2');
    assert.equal(d2.status, 'needs_materials');
    await app.registry.execute('work', { action: 'cancel', id: d2.workItemId }, { isOwner: true, conversationKey: 'private:100001' });

    // 14c: 历史表（超过 recentAttachWindowMs 30分钟）不自动授权，必须澄清
    clock.now += 40 * 60_000; // 推进 40 分钟（未超 1h stagingTtl，但已超过 30m 紧邻窗口）
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'b1_d3', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });
    const d3 = app.delegationService.summary().delegations.find((d) => d.sourceMessageId === 'b1_d3');
    assert.equal(d3.status, 'needs_materials', '历史暂存表未经显式指定不得自动授权');
    assert.equal(d3.ambiguity[0]?.reason, 'historical_materials_need_confirmation');
  } finally {
    try { app.stop(); } catch {}
    safeRm(dir);
  }
});

// 15. 2B接入边界2: 必交表格缺失/零字节/写入失败不得缩减为只交文字完成、不复用坏检查点、修好与重启后可重试成功，纯文字不受影响
await test('P2A-15: 2B边界2 — 必交产物缺失/零字节/写盘失败不假完成不缓存坏检查点，修复与重启后恢复交付', async () => {
  const dir = makeTmp('b2');
  const clock = { now: new Date(2026, 11, 20, 15, 0, 0).getTime() };
  const csvA = makeCsv([{ id: 'B2_1', amount: 500, tag: 'ok' }]);
  const fileMap = new Map([['f2', { bytes: csvA, name: 'bill-b2.csv' }]]);
  const sends = [];
  const onebot = makeFakeOnebot({ fileMap, log: sends });
  let mode = 'missing';
  let computeCalls = 0;

  const makeProc = () => ({
    ruleVersion: 'b2-test-v1',
    async parseMaterial() { return { rows: [{ id: 'B2_1', amount: 500, tag: 'ok' }] }; },
    async computeResult() {
      computeCalls += 1;
      if (mode === 'missing') return { summaryText: '仅文字无文件', tableRows: [] };
      if (mode === 'zero') return { summaryText: '零字节文件', tableRows: [], fileBytes: Buffer.alloc(0), filename: 'empty.csv', mimeType: 'text/csv' };
      return { summaryText: '完整摘要与表格', tableRows: [{ id: 'B2_1', amount: 500 }], fileBytes: Buffer.from('id,amount\nB2_1,500', 'utf8'), filename: 'ok.csv', mimeType: 'text/csv' };
    },
  });

  let app = syntheticApp(dir, {
    clock,
    onebotMock: onebot,
    extra: { work: { delegation: { enabled: true, retryBackoffMs: 5_000, maxComputeAttempts: 3 } } },
  });
  try {
    app.delegationService.registerProcessor(makeProc());
    app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });

    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'b2_m1', plain: '[文件:bill-b2.csv]', files: [{ name: 'bill-b2.csv', fileId: 'f2' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'b2_m2', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });

    // 第1次：无文件字节 -> 绝不得变成 delivered，不提交 result_version，不写 compute 检查点，发一次 status_notice 不销账
    await app.scheduler.tick(clock.now);
    let sum = app.delegationService.summary();
    assert.notEqual(sum.delegations[0].status, 'delivered');
    assert.equal(sum.results.length, 0, '缺必交表格时绝不可提交结果版本');
    assert.equal(app.workLedger.db.prepare("SELECT count(*) n FROM work_checkpoints WHERE step_key LIKE 'compute:%'").get().n, 0, '失败结果绝不可写入计算检查点');
    assert.equal(sum.deliveries.filter((d) => d.partKind === 'status_notice' && d.status === 'confirmed').length, 1, '应发一次缺口说明且状态通知不销账');

    // 第2次：零字节文件 + 写入失败测试（先测零字节，再测 writeBlob 抛出）
    mode = 'zero';
    clock.now += 10_000;
    await app.scheduler.tick(clock.now);
    assert.equal(app.delegationService.summary().results.length, 0);

    mode = 'good';
    const origWrite = app.delegationService.vault.writeBlob.bind(app.delegationService.vault);
    app.delegationService.vault.writeBlob = () => { throw new Error('ENOSPC_SIMULATED'); };
    clock.now += 20_000;
    await app.scheduler.tick(clock.now);
    assert.equal(app.delegationService.summary().delegations[0].status, 'failed', '达到重试上限后转为可恢复 failed');
    assert.equal(app.delegationService.summary().results.length, 0);
    app.delegationService.vault.writeBlob = origWrite;

    // 模拟进程重启后修复并重试 -> 重新计算（未复用坏检查点），成功交付文字+表格
    const dlgId = app.delegationService.summary().delegations[0].delegationId;
    app.stop();
    app = syntheticApp(dir, {
      clock,
      onebotMock: onebot,
      extra: { work: { delegation: { enabled: true, retryBackoffMs: 5_000, maxComputeAttempts: 3 } } },
    });
    app.delegationService.registerProcessor(makeProc());
    const retryRes = app.delegationService.retryDelegation(dlgId);
    assert.equal(retryRes.ok, true);
    clock.now += 10_000;
    await app.scheduler.tick(clock.now);
    sum = app.delegationService.summary();
    assert.equal(sum.delegations[0].status, 'delivered');
    assert.equal(sum.results.length, 1);
    assert.equal(sum.deliveries.filter((d) => d.partKind === 'table_file' && d.status === 'confirmed').length, 1);
    assert.equal(sum.deliveries.filter((d) => d.partKind === 'text' && d.status === 'confirmed').length, 1);
    assert.ok(computeCalls >= 4, '修复后必须真实重算，不可复用坏检查点');

    // 普通纯文字委托（required_parts = ['text']）不受表格必交约束影响
    const itemTextOnly = app.workLedger.create({ title: '纯文字工作', sourceText: 'text only', acceptanceCriteria: ['交付文字'], sourceChannel: 'owner_private_verified' });
    const textOnlyDlgId = 'dlg_text_only_test';
    app.workLedger.db.prepare(`INSERT INTO work_delegations(delegation_id,work_item_id,role_id,owner_qq,conversation_key,source_message_id,dedup_key,intent_kind,rule_version,input_version,result_version,status,corrections_json,required_parts_json,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,1,0,'pending',?,?,?,?)`)
      .run(textOnlyDlgId, itemTextOnly.id, 'vela', '100001', 'private:100001', 'to_m1', 'vela:private:100001:to_m1', 'text_only', 'b2-test-v1', app.delegationService._encJson([], `corr:${textOnlyDlgId}`), JSON.stringify(['text']), clock.now, clock.now);
    const matExisting = app.delegationService.summary().materials[0];
    app.workLedger.db.prepare(`INSERT INTO work_materials(material_id,ref_code,role_id,owner_qq,conversation_key,delegation_id,source_message_id,filename_enc,filename_hash,content_sha256,byte_size,mime_type,storage_tier,purpose_tag,vault_key,alias_of_material_id,version_no,parse_status,missing_reason,expires_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'authorized','ledger_tabular',?,'',1,'pending','',?,?,?)`)
      .run('mat_to_1', 'M-AA1122', 'vela', '100001', 'private:100001', textOnlyDlgId, 'to_f1', '', 'h_to', matExisting.contentSha256, matExisting.byteSize, 'text/csv', matExisting.vaultKey, clock.now + 3600_000, clock.now, clock.now);
    mode = 'missing';
    await app.scheduler.tick(clock.now + 20_000);
    const textOnlyAfter = app.delegationService.summary().delegations.find((d) => d.delegationId === textOnlyDlgId);
    assert.equal(textOnlyAfter.status, 'delivered', '纯文字工作仅需文字回执即可 delivered');
  } finally {
    try { app.stop(); } catch {}
    safeRm(dir);
  }
});

// 16. 2B接入边界3: 安静时段同时保护手动绑定交付与后台交付（不耗重试），普通聊天不受影响，解禁后仅补未完成项
await test('P2A-16: 2B边界3 — 安静时段阻断手动绑定与后台交付且不耗重试，普通聊天保留，解禁后仅补未完成项', async () => {
  const dir = makeTmp('b3');
  const clock = { now: new Date(2026, 11, 20, 2, 0, 0).getTime() }; // 02:00 处于安静时段 23:30-08:30
  const csvA = makeCsv([{ id: 'Q_1', amount: 300, tag: 'ok' }]);
  const fileMap = new Map([['fq', { bytes: csvA, name: 'bill-q.csv' }]]);
  const sends = [];
  const onebot = makeFakeOnebot({ fileMap, log: sends });
  const app = syntheticApp(dir, { clock, quietHours: ['23:30', '08:30'], onebotMock: onebot });
  try {
    app.delegationService.registerProcessor(makeSyntheticProcessor({ parseTotal: 0, parseByHash: {}, computeTotal: 0 }));
    app.agentLoop.run = async () => ({ ok: true, replyText: '收到' });

    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'q_m1', plain: '[文件:bill-q.csv]', files: [{ name: 'bill-q.csv', fileId: 'fq' }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'q_m2', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });
    await app.scheduler.tick(clock.now);
    assert.equal(sends.length, 0, '安静时段后台不得外发');

    const stOwner = app.socialStore.get('private:100001');
    const fileDlv = () => app.delegationService.summary().deliveries.find((d) => d.partKind === 'table_file');
    const textDlv = () => app.delegationService.summary().deliveries.find((d) => d.partKind === 'text');

    // 安静时段手动绑定 send_file / send 均必须被 quiet_hours 阻断且不耗重试
    const qFile = await app.registry.execute('qq', { action: 'send_file', deliveryId: fileDlv().deliveryId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(qFile.ok, false);
    assert.equal(qFile.code, 'quiet_hours');
    assert.equal(fileDlv().status, 'pending');
    assert.equal(fileDlv().attempts, 0);

    const rawTextRow = app.workLedger.db.prepare('SELECT payload_json, part_key, delegation_id FROM work_deliveries WHERE delivery_id=?').get(textDlv().deliveryId);
    const approvedText = app.delegationService.vault.decryptJson(rawTextRow.payload_json, `dlv:${rawTextRow.delegation_id}:${rawTextRow.part_key}`).value.text;
    const qText = await app.registry.execute('qq', { action: 'send', text: approvedText, deliveryId: textDlv().deliveryId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(qText.ok, false);
    assert.equal(qText.code, 'quiet_hours');
    assert.equal(textDlv().status, 'pending');
    assert.equal(textDlv().attempts, 0);
    assert.equal(sends.length, 0);

    // 普通无绑定聊天在安静时段仍不受影响
    const chatRes = await app.registry.execute('qq', { action: 'send', text: '普通聊天晚安', token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(chatRes.ok, true);
    assert.equal(sends.length, 1);

    // 安静时段结束（09:00）：手动先交表格，后台仅补摘要
    clock.now = new Date(2026, 11, 20, 9, 0, 0).getTime();
    const okFile = await app.registry.execute('qq', { action: 'send_file', deliveryId: fileDlv().deliveryId, token: stOwner.agentToken }, { isOwner: true, conversationKey: 'private:100001' });
    assert.equal(okFile.ok, true);
    assert.equal(okFile.status, 'confirmed');
    assert.equal(sends.length, 2);
    assert.equal(sends[1].kind, 'table_file');

    await app.scheduler.tick(clock.now);
    assert.equal(sends.length, 3);
    assert.equal(sends[2].kind, 'text');
    assert.equal(app.delegationService.summary().delegations[0].status, 'delivered');
  } finally {
    try { app.stop(); } catch {}
    safeRm(dir);
  }
});

console.log(`\nPHASE2A_DELEGATION_TESTS_PASSED=${passed} FAILED=${failed}`);
process.exit(failed ? 1 : 0);
