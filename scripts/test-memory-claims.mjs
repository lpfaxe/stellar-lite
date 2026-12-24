// 记忆更正回归：现行投影、追加式更正链、工具证据闸与 AgentLoop 回放联动。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {directFixture,panelFixture} from './memory-evidence-fixtures.mjs';
import {verifiedCurrentFact} from '../core/memory/memory-integrity.js';

export async function runMemoryClaimTests({ testCase, app }) {
  const assert = (await import('node:assert/strict')).default;
  const memoryDb = await import('../core/memory/memory-db.js');
  const claims = await import('../core/memory/memory-claims.js');

  await testCase('Test 118: 记忆更正数据层 — 改期/取消/补充/幂等/证据链与旧行迁移', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-data-'));
    const file = path.join(dir, 'memory.db');
    try {
      const db = memoryDb.openDb({ file });
      const owner = 'u1';
      const baseEntry = { db, ownerId: owner, kind: 'promise', label: '12月旅游安排', actor: 'owner', requireEvidence: true, source: 'owner_claim', eventType: 'qq:private-message', conversationKey: 'private:u1', sessionKey: 'owner:private' };
      const bound=text=>directFixture(db,{ownerId:owner,text});
      let r = claims.saveClaim({ ...baseEntry, ...bound('我的12月旅游安排是12月2日去旅游'), relation:'new',text:'12月2日去旅游',evidenceNote:'原话' });
      assert.ok(r.ok && r.outcome === 'created', '新说法应创建成功');
      const id = r.factId;
      const exists = claims.saveClaim({ ...baseEntry, ...bound('我的12月旅游安排是12月5日去旅游'), relation:'new',label:'12月旅游安排',text:'12月5日去旅游' });
      assert.ok(!exists.ok && exists.code === 'claim_exists', '同槽不同值不得静默并存或覆盖');
      const correctedSource=bound('12月旅游安排改成12月4日去旅游');
      r = claims.saveClaim({ ...baseEntry,...correctedSource,relation:'corrected',targetId:id,text:'12月4日去旅游',evidenceNote:'改期',idempotencyKey:'turn-1-correct' });
      assert.ok(r.ok && r.outcome === 'corrected' && r.revision === 2, '改期产生第二版');
      let facts = memoryDb.listFacts({ ownerId: owner, db });
      assert.equal(facts.length, 1);
      assert.equal(facts[0].text, '12月4日去旅游', '现行投影只留新值');
      let searched = memoryDb.searchFacts({ q: '12月2日', ownerId: owner, db });
      assert.ok(searched.every((f) => !String(f.text).includes('12月2日')), '旧值不可从现行事实检索命中');
      searched = memoryDb.searchFacts({ q: '12月4日', ownerId: owner, db });
      assert.ok(searched.some((f) => f.id === id), '新值可检索');
      const prompt = memoryDb.formatFactsForModel(facts, { audience: 'owner', maxChars: 2000 });
      assert.ok(prompt.includes('12月4日') && !prompt.includes('12月2日'), '模型事实区只含现行值');
      let hist = claims.claimHistory({ db, ownerId: owner, claimId: id });
      assert.ok(hist.ok && hist.revisions.length === 2 && hist.relations.length === 2);
      assert.equal(hist.revisions[0].text, '12月4日去旅游');
      assert.equal(hist.revisions[0].status, 'active');
      assert.equal(hist.revisions[1].text, '12月2日去旅游');
      assert.equal(hist.revisions[1].status, 'superseded');
      const oldNew = hist.relations.find((x) => x.relation === 'corrected');
      assert.ok(oldNew && oldNew.oldValue === '12月2日去旅游' && oldNew.newValue === '12月4日去旅游', '旧值→新值关系保留');
      assert.ok(String(oldNew.evidenceText || '').includes('改成12月4日'), '证据原文保留');
      const cid = r.correctionId;
      const replay = claims.saveClaim({ ...baseEntry,...correctedSource,relation:'corrected',targetId:id,text:'12月4日去旅游',evidenceNote:'改期',idempotencyKey:'turn-1-correct' });
      assert.ok(replay.ok && replay.replayed === true && replay.correctionId === cid, '同键同载荷重放返回同一回执');
      const conflict = claims.saveClaim({ ...baseEntry,...bound('12月旅游安排改成12月6日去旅游'),relation:'corrected',targetId:id,text:'12月6日去旅游',idempotencyKey:'turn-1-correct' });
      assert.ok(!conflict.ok && conflict.code === 'idempotency_conflict', '同键不同载荷拒绝');
      r = claims.saveClaim({ ...baseEntry,...bound('我的12月旅游安排是12月4日去旅游'),relation:'reaffirmed',targetId:id,text:'12月4日去旅游' });
      assert.ok(r.ok && r.outcome === 'reaffirmed' && r.current.text === '12月4日去旅游');
      hist = claims.claimHistory({ db, ownerId: owner, claimId: id });
      assert.ok(hist.revisions.length === 2 && hist.relations.length === 3, '重申不新增版本，只追加证据关系');
      const blocked = memoryDb.upsertFact({ ownerId: owner, kind: 'promise', label: '12月旅游安排', text: '12月2日去旅游', source: 'auto', db });
      assert.ok(!blocked.ok && blocked.code === 'claim_managed', '后台同槽自动抽取绕不过管理事实');
      const resurrect = memoryDb.upsertFact({ ownerId: owner, kind: 'promise', label: '另一个安排', text: '12月2日去旅游', source: 'dream', db });
      assert.ok(!resurrect.ok && resurrect.code === 'needs_confirmation', '无证模型推断仅待核，不能冒充另一槽现行事实');
      const blockedUpdate = memoryDb.updateFact(id, { text: '12月1日去旅游' }, { db });
      assert.ok(!blockedUpdate.ok && blockedUpdate.code === 'claim_managed', '旧 updateFact 直改被拦');
      r = claims.saveClaim({ ...baseEntry,...bound('我的出游相机安排是记得带上相机'),relation:'supplemented',targetId:id,label:'出游相机安排',text:'记得带上相机',privacy:'private' });
      assert.ok(r.ok && r.outcome === 'supplemented' && r.parentClaimId === id, '补充是分支而非覆盖');
      const sid = r.factId;
      const evCount = db.prepare('SELECT COUNT(*) n FROM memory_claim_evidence WHERE owner_id=?').get(owner).n;
      const rep = claims.saveClaim({ ...baseEntry,...bound('我的出游相机安排是记得带上相机'),relation:'supplemented',targetId:id,label:'出游相机安排',text:'记得带上相机',privacy:'private' });
      assert.ok(rep.ok && rep.outcome === 'unchanged' && rep.revisionId === r.revisionId, '重复补充不新增版本');
      const evCount2 = db.prepare('SELECT COUNT(*) n FROM memory_claim_evidence WHERE owner_id=?').get(owner).n;
      assert.equal(evCount2, evCount + 1, '重复补充只多一条证据');
      facts = memoryDb.listFacts({ ownerId: owner, db });
      assert.ok(facts.length === 2 && facts.some((f) => f.id === sid && f.text === '记得带上相机'), '主事实与补充都保留');
      r = claims.saveClaim({ ...baseEntry,...bound('取消12月旅游安排'),relation:'cancelled',targetId:id });
      assert.ok(r.ok && r.outcome === 'cancelled' && r.current.status === 'cancelled');
      facts = memoryDb.listFacts({ ownerId: owner, db });
      assert.ok(!facts.some((f) => f.id === id), '取消后主事实不再现行');
      searched = memoryDb.searchFacts({ q: '12月4日', ownerId: owner, db });
      assert.ok(!searched.some((f) => f.id === id), '取消后不再可检索');
      hist = claims.claimHistory({ db, ownerId: owner, claimId: id });
      assert.ok(hist.revisions[0].status === 'cancelled' && hist.revisions[1].status === 'superseded' && hist.revisions.length === 3, '取消仍保留全部旧版');
      const list = claims.claimHistory({ db, ownerId: owner });
      assert.ok(list.ok && list.claims.length >= 2, '不指定 id 可列出最近的事实');
      r = claims.saveClaim({ ...baseEntry,...bound('12月旅游安排改成12月4日去旅游（恢复）'),relation:'corrected',targetId:id,text:'12月4日去旅游（恢复）',privacy:'normal' });
      assert.ok(r.ok && r.current.status === 'active' && r.revision === 4, '取消后可显式更正为重新生效的版本');
      const manual = claims.saveManualFact({ db,...panelFixture({ownerId:owner,text:'奶茶'}),kind:'like',label:'饮品',text:'奶茶',privacy:'normal',source:'manual' });
      assert.ok(manual.ok && manual.created);
      const manual2 = claims.saveManualFact({ db,...panelFixture({ownerId:owner,text:'咖啡'}),kind:'like',label:'饮品',text:'咖啡',privacy:'normal',source:'manual' });
      assert.ok(manual2.ok && manual2.id === manual.id && manual2.duplicated, '面板人工修改仍同一条现行事实');
      const del = memoryDb.deleteFact(manual.id, { db });
      assert.ok(del.ok);
      const hd = claims.claimHistory({ db, ownerId: owner, claimId: manual.id });
      const leftRev = db.prepare('SELECT COUNT(*) n FROM memory_claim_revision WHERE claim_id=?').get(manual.id).n;
      const leftEv = db.prepare("SELECT COUNT(*) n FROM memory_claim_evidence WHERE owner_id=? AND message_excerpt LIKE '%奶茶%'").get(owner).n;
      assert.ok(!hd.ok && hd.code === 'not_found' && leftRev === 0 && leftEv === 0, '显式删除事实同步清理版本与证据');
      db.close();
      const legacy = path.join(dir, 'legacy.db');
      const db2 = memoryDb.openDb({ file: legacy });
      db2.prepare("INSERT INTO fact(owner_id,kind,label,text,privacy,weight,source,updated_at,day_key,at) VALUES ('u2','like','食物','火锅','normal',3,'legacy',123,'2026-12-15',123)").run();
      assert.equal(claims.ensureClaimRows(db2), 1, '旧式 fact 行可回填为初始版本');
      const oldId = db2.prepare("SELECT id FROM fact WHERE owner_id='u2'").get().id;
      const mh = claims.claimHistory({ db: db2, ownerId: 'u2', claimId: oldId });
      assert.ok(mh.ok && mh.claim.revision === 1 && mh.claim.status === 'active' && mh.revisions[0].relation === 'initial' && mh.revisions[0].text === '火锅');
      assert.equal(verifiedCurrentFact(db2,db2.prepare('SELECT * FROM fact WHERE id=?').get(oldId)),false,'旧迁移行有历史但未核验');
      db2.close();
    } finally {
      try { memoryDb.closeDb({ file }); } catch {}
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  });

  await testCase('Test 119: 更正记忆读取边界 — 证据须原话、历史仅主人可查、旧值不注入索引', async () => {
    const { MemoryService } = await import('../core/memory/service.js');
    const { createMemoryTool } = await import('../tools/memory/index.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-tool-'));
    const subPaths = { dataDir: dir, charactersDir: path.join(dir, 'characters'), stateDir: path.join(dir, 'state') };
    fs.mkdirSync(subPaths.charactersDir, { recursive: true });
    fs.mkdirSync(subPaths.stateDir, { recursive: true });
    const owner = 'u_claim';
    const svc = new MemoryService(subPaths, { characterId: 'cetus', ownerQQ: owner });
    try {
      const cfg = { ...app.getConfig(), characterId:'cetus',ownerQQ: owner };
      const memTool = createMemoryTool({ memoryService: svc, getConfig: () => cfg });
      const {bindOwnerEvidence,trustedOwnerSource}=await import('../core/brain/owner-evidence.js');
      const ctx=text=>{const ev=directFixture(svc.db(),{ownerId:owner,text});const task={isOwner:true,trusted:true,ownerChat:true,audience:'owner',sessionKey:'owner:private',conversationKey:'private:'+owner,peerId:owner,category:'qq',eventType:'qq:private-message',requestMessageId:ev.messageId,ownerEvidence:bindOwnerEvidence(cfg,{userId:owner,key:'private:'+owner,messageId:ev.messageId,ownerRawText:text},ev.messageAt)};return {...task,claimSource:trustedOwnerSource(cfg,task)};};
      const original = '我的12月旅游安排是12月2日去旅游。';
      let r = await memTool({ action: 'claim_save', kind: 'promise', label: '12月旅游安排', text: '12月2日去旅游', evidence: original, privacy: 'private' }, ctx(original));
      assert.ok(r.ok && r.outcome === 'created' && r.factId > 0, '主人当前私聊原话可建立事实');
      const id = r.factId;
      const fakeText = '12月旅游安排改成12月4日去旅游。';
      let bad = await memTool({ action: 'claim_save', kind: 'promise', label: '12月旅游安排', text: '12月5日去旅游', evidence: '12月5日去旅游', relation: 'corrected', targetId: id }, ctx(fakeText));
      assert.ok(!bad.ok && ['evidence_not_in_message','evidence_not_complete','unsupported_value'].includes(bad.code), '证据不在当前原话内必须拒绝');
      bad = await memTool({ action: 'claim_save', kind: 'promise', label: '12月旅游安排', text: '12月9日去旅游', evidence: '改成12月4日去旅游' }, { isOwner: true, conversationKey: 'private:u_claim' });
      assert.ok(!bad.ok && bad.code === 'untrusted_source', '后台/回顾上下文不是主人原话');
      r = await memTool({ action: 'claim_save', kind: 'promise', label: '12月旅游安排', text: '12月4日去旅游', evidence:fakeText, relation:'corrected', targetId:id,note:'主人改期' }, ctx(fakeText));
      assert.ok(r.ok && r.outcome === 'corrected' && r.revision === 2, '引用当轮原话可将旧值改为新值');
      const denied = await memTool({ action: 'claim_history', id }, { isOwner: false, conversationKey: 'group:999' });
      assert.ok(!denied.ok && ['forbidden','explicit_archive_request_required'].includes(denied.code)&&!denied.revisions, '群聊/非主人不能查看证据链');
      const historyRequest='请核对我的历史更正链';
      const history = await memTool({action:'claim_history',id},{...ctx(historyRequest),archiveRequest:historyRequest});
      assert.ok(history.ok && history.revisions.length === 2 && history.relations.some((x) => x.relation === 'corrected' && String(x.evidenceText || '').includes('改成12月4日去旅游')));
      const listed = await memTool({ action: 'facts_list' }, { isOwner: true, conversationKey: 'private:u_claim' });
      assert.equal(listed.facts.length, 1);
      assert.equal(listed.facts[0].text, '12月4日去旅游');
      const overwrite = await memTool({ action: 'fact_save', kind: 'promise', label: '12月旅游安排', text: '12月2日去旅游' }, { isOwner: true, conversationKey: 'private:u_claim' });
      assert.ok(!overwrite.ok && ['claim_managed','needs_confirmation','untrusted_source','evidence_required'].includes(overwrite.code), '旧 fact_save 不能绕过更正链覆盖');
      assert.equal(svc.stats().facts, 1, '记忆统计只数有效事实');
      const search = svc.search({ ownerId: owner, q: '12月2日去旅游', scope: 'owner' });
      assert.ok(search.claimNotice && search.claimNotice.includes('旧说法已失效'), '检索带失效提示');
      assert.ok(search.facts.every((f) => !String(f.text).includes('12月2日')), '事实检索不回旧值');
      const now = Date.now();
      memoryDb.insertTopic({ topic: { id: 'tp_claim_old_summary', ownerId: owner, conversationKey: 'private:u_claim', dayKey: '2026-12-15', title: '12月旅游安排', summary: '主人原计划12月2日去旅游。', startedAt: now - 1000, endedAt: now - 500 }, rows: [{ id: 1, role: 'user', speaker_id: owner, speaker_name: '主', text: '原计划12月2日去旅游。', at: now - 1000 }, { id: 2, role: 'self', speaker_id: 'bot', speaker_name: '她', text: '好呀', at: now - 500 }], db: svc.db() });
      const index = svc.buildLightIndex({ conversationKey: 'private:u_claim', queryText: '12月旅游安排怎么定', audience: 'owner', maxChars: 1000, sessionKey: 's_claim_new' });
      assert.ok(index.includes('12月4日去旅游'), '索引含当前有效值');
      assert.ok(svc.availableFacts({ownerId:owner}).every(f=>!f.text.includes('12月2日')), '旧值不得作为可用现行事实；无绑定的历史摘要保留而非全文屏蔽');
      svc._invalidateCache?.();
      const groupIndex = svc.buildLightIndex({ conversationKey: 'group:999', queryText: '12月旅游安排怎么定', audience: 'group', sessionKey: 's_claim_group' });
      assert.ok(!groupIndex.includes('12月4日去旅游'), '群聊索引不泄露 private 事实');
      const manual = svc.saveFact({...panelFixture({ownerId:owner,text:'12月6日去旅游'}),kind:'promise',label:'12月旅游安排',text:'12月6日去旅游',privacy:'private',source:'manual'});
      assert.ok(manual.ok && manual.id === id && manual.duplicated, '面板人工修改保留同一事实 id');
      svc._invalidateCache?.();
      const afterManual = svc.buildLightIndex({ conversationKey: 'private:u_claim', queryText: '12月旅游安排怎么定', audience: 'owner', maxChars: 1000, sessionKey: 's_claim_new_2' });
      assert.ok(afterManual.includes('12月6日去旅游') && svc.availableFacts({ownerId:owner}).every(f=>!f.text.includes('12月4日')), '人工更正后的索引只含最新现行值');
      const h2 = svc.claimHistory({ ownerId: owner, claimId: id });
      assert.ok(h2.revisions.length === 3 && h2.revisions[0].text === '12月6日去旅游' && h2.revisions[0].status === 'active', '人工修改也追加版本');
    } finally {
      svc.close();
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  });

  await testCase('Test 120: AgentLoop 原话更正闭环 — 自动落链、下一轮提示仅注入新安排并保留可查证据', async () => {
    const { AgentLoop } = await import('../core/brain/agent-loop.js');
    const { SessionStore } = await import('../core/brain/session-store.js');
    const { MemoryService } = await import('../core/memory/service.js');
    const { createMemoryTool } = await import('../tools/memory/index.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-loop-'));
    const subPaths = { dataDir: dir, charactersDir: path.join(dir, 'characters'), stateDir: path.join(dir, 'state') };
    fs.mkdirSync(subPaths.charactersDir, { recursive: true });
    fs.mkdirSync(subPaths.stateDir, { recursive: true });
    const owner = 'u_claim_loop';
    const svc = new MemoryService(subPaths, { characterId: 'cetus', ownerQQ: owner });
    try {
      const store = new SessionStore(dir);
      const baseCfg = app.getConfig();
      const cfg = { ...baseCfg, characterId:'cetus',ownerQQ: owner, context: { ...baseCfg.context, compactThresholdTokens: 40000 } };
      const memTool = createMemoryTool({ memoryService: svc, getConfig: () => cfg });
      const registry = { overviewText: () => '', openAiTools: () => [], firstUseNotice: () => '', async execute(name, args, ctx) { assert.equal(name, 'memory'); return memTool(args, ctx); } };
      const requests = [];
      let llmTurn = 0;
      const llmClient = { async chat({ messages }) {
        requests.push(JSON.parse(JSON.stringify(messages)));
        const last = messages.at(-1);
        if (last.role !== 'tool') {
          llmTurn += 1;
          let args;
          if (llmTurn === 1) args = { action: 'claim_save', kind: 'promise', label: '12月旅游安排', text: '12月2日去旅游', evidence:'我的12月旅游安排是12月2日去旅游。',relation:'new',privacy:'private' };
          else if (llmTurn === 2) { const row = svc.listFacts({ ownerId: owner })[0]; args = { action: 'claim_save', kind: 'promise', label: '12月旅游安排', text: '12月4日去旅游', evidence:'不对，把12月2日去旅游改成12月4日去旅游。',relation:'corrected',targetId:row.id, privacy: 'private', note: '主人改期' }; }
          else return { model: 'dsv4.1', attempts: 1, usage: { prompt_tokens: 1200, completion_tokens: 8 }, message: { role: 'assistant', content: '旅游定在12月4日去。' } };
          return { model: 'dsv4.1', attempts: 1, usage: { prompt_tokens: 900, completion_tokens: 20 }, message: { role: 'assistant', content: null, tool_calls: [{ id: `claim-call-${llmTurn}`, type: 'function', function: { name: 'memory', arguments: JSON.stringify(args) } }] } };
        }
        return { model: 'dsv4.1', attempts: 1, usage: { prompt_tokens: 1100, completion_tokens: 8 }, message: { role: 'assistant', content: llmTurn === 1 ? '记下了。' : '好，改成12月4日。' } };
      } };
      const usageLedger = { checkBudget: () => ({ allowed: true }), record: () => ({ costCny: 0, buckets: { cacheMiss: 10, cacheHit: 0, cacheWrite: 0, output: 5 } }) };
      const logger = { info() {}, warn() {}, error() {}, debug() {} };
      const loop = new AgentLoop({ paths: app.paths, getConfig: () => cfg, memoryService: svc, socialStore: app.socialStore, sessionStore: store, usageLedger, registry, llmClient, logger });
      const {bindOwnerEvidence}=await import('../core/brain/owner-evidence.js');
    let mid=0;
    const runOwner = (text) => {const requestMessageId='claim-e2e-'+(++mid),ev=directFixture(svc.db(),{ownerId:owner,text,messageId:requestMessageId});return loop.run({sessionKey:'owner:private',conversationKey:'private:u_claim_loop',category:'qq',eventType:'qq:active-mode',peerId:owner,isOwner:true,trusted:true,audience:'owner',ownerChat:true,requestMessageId,messageAt:ev.messageAt,ownerEvidence:bindOwnerEvidence(cfg,{userId:owner,key:'private:'+owner,messageId:requestMessageId,ownerRawText:text},ev.messageAt),eventSummary:text,queryText:text,maxRounds:4,toolsEnabled:true});};
      const original = '我的12月旅游安排是12月2日去旅游。';
      const r1 = await runOwner(original);
      assert.equal(r1.ok, true, `首轮应完成：${JSON.stringify(r1).slice(0, 300)}`);
      let facts = svc.listFacts({ ownerId: owner });
      assert.equal(facts.length, 1);
      assert.equal(facts[0].text, '12月2日去旅游');
      const id = facts[0].id;
      const corrected = '不对，把12月2日去旅游改成12月4日去旅游。';
      const r2 = await runOwner(corrected);
      assert.equal(r2.ok, true, `更正轮应完成：${JSON.stringify(r2).slice(0, 300)}`);
      facts = svc.listFacts({ ownerId: owner });
      assert.ok(facts.length === 1 && facts[0].text === '12月4日去旅游', '真实 AgentLoop 的工具调用将现行值改为新日期');
      assert.equal(requests.length, 4, '更正轮各含工具调用与最终回答两次模型请求');
      const turn2First = requests[2];
      assert.equal(turn2First.at(-1).role, 'user');
      const correctionPrompt = String(turn2First.at(-1).content);
      assert.ok(correctionPrompt.includes(corrected), '当前来信本身作为本轮事件完整进入提示');
      const historyRequest='请核对我的历史更正链',historySource=directFixture(svc.db(),{ownerId:owner,text:historyRequest});
      const history = await memTool({action:'claim_history',id},{isOwner:true,conversationKey:'private:u_claim_loop',requestMessageId:historySource.messageId,archiveRequest:historyRequest});
      assert.ok(history.ok && history.revisions.length === 2 && history.revisions[1].text === '12月2日去旅游' && history.revisions[1].status === 'superseded');
      const link = history.relations.find((x) => x.relation === 'corrected');
      assert.ok(link && link.oldValue === '12月2日去旅游' && link.newValue === '12月4日去旅游' && String(link.evidenceText || '').includes('改成12月4日去旅游'), '从真实会话证据可回查旧→新链');
      const followup = '那旅游是哪天去来着？';
      const r3 = await runOwner(followup);
      assert.equal(r3.ok, true, `改期后的下一轮应完成：${JSON.stringify(r3).slice(0, 300)}`);
      assert.equal(requests.length, 5, '改期后的下一轮模型请求只有一次、不再调用工具');
      const nextPrompt = String(requests[4].at(-1).content);
      const memoryPart = nextPrompt.split('【当前事件')[0];
      assert.ok(memoryPart.includes('12月4日去旅游'), '改期生效后的下一轮动态记忆区包含新安排');
      assert.ok(svc.availableFacts({ownerId:owner}).every(f=>!f.text.includes('12月2日去旅游')), '旧值不属于新版可用事实，原消息仍保留可追溯');
      assert.ok(nextPrompt.includes(followup), '改期后的下一轮事件原文完整进入提示');
      const saved = store.load('owner:private'); // same canonical key as the QQ entry used above
      assert.ok(saved.messages.some((m) => m.role === 'user' && String(m.content).includes(corrected)), '主人本轮原话也按 P0 字节落盘');
    } finally {
      svc.close();
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  });
}
