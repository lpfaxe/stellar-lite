import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  openDb,
  closeDb,
  saveManualFact,
  searchFacts,
  insertTopic,
  updateTopicTitle,
  readTopic,
  search,
  expandSearchTokens,
  tokenizeSearchQuery,
  isPureGreetingQuery,
  extractHitSnippet,
  upsertPage,
  ensureSubjectForOwner,
} from '../core/memory/memory-db.js';
import { extractFacts } from '../core/memory/memory-facts.js';
import { runDream } from '../core/memory/memory-worker.js';
import { MemoryService } from '../core/memory/service.js';
import { createMemoryTool } from '../tools/memory/index.js';
import {panelFixture,directFixture} from './memory-evidence-fixtures.mjs';
function confirmedFact(entry){const r=saveManualFact({...entry,...panelFixture({ownerId:entry.ownerId,roleKey:'deepseek',text:entry.text})});assert.ok(r.ok,JSON.stringify(r));return r;}

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lite-mem-opt-'));
  const dbFile = path.join(dir, 'memory.db');
  return { dir, dbFile, cleanup: () => { try { closeDb({ file: dbFile }); } catch {} fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('synonym expansion + literal outranks synonym + searchFacts rerank', () => {
  const env = makeTempEnv();
  try {
    const db = openDb({ file: env.dbFile });
    const owner = '1000000101';
    confirmedFact({ ownerId: owner, kind: 'allergy', label: '过敏:甲壳类', text: '对甲壳类海鲜过敏', privacy: 'private', weight: 5, db });
    confirmedFact({ ownerId: owner, kind: 'dislike', label: '不喜欢:熬夜', text: '不喜欢熬夜太晚', privacy: 'normal', weight: 3, db });
    confirmedFact({ ownerId: owner, kind: 'like', label: '喜欢:大闸蟹', text: '喜欢拍照看大闸蟹秋景', privacy: 'normal', weight: 2, db });

    const exp = expandSearchTokens(tokenizeSearchQuery('晚饭吃大闸蟹行吗'));
    assert.ok(exp.coreTokens.includes('大闸蟹'));
    assert.ok(exp.expandedTokens.includes('海鲜') || exp.expandedTokens.includes('甲壳类'));

    const factHits = searchFacts({ q: '晚饭吃大闸蟹行吗', ownerId: owner, scope: 'current', limit: 5, db });
    assert.ok(factHits.length >= 2);
    // 直接字面命中「大闸蟹」排最前，同时同义扩展召回「对甲壳类海鲜过敏」
    assert.equal(factHits[0].label, '喜欢:大闸蟹');
    assert.ok(factHits.some((f) => f.label === '过敏:甲壳类'));

    // 纯问海鲜/甲壳类也能召回，且精确分高于弱匹配
    const seaHits=searchFacts({q:'大闸蟹',ownerId:owner,scope:'current',limit:5,db});
    assert.ok(seaHits.some(h=>h.text.includes('甲壳类海鲜过敏')),'当前已核验过敏事实仍须同义召回');
    const rawHits=search({q:'大闸蟹',ownerId:owner,scope:'owner',audience:'owner',limit:5,db});
    assert.ok(rawHits.every(h=>h.ref_type!=='fact'),'原话通道不将结构化事实正文再当历史原话泄漏');
  } finally {
    env.cleanup();
  }
});

test('runDream writes search keywords into search_doc for alias recall', async () => {
  const env = makeTempEnv();
  try {
    const db = openDb({ file: env.dbFile });
    const owner = '1000000102';
    const sub = ensureSubjectForOwner(owner, { db });
    assert.ok(sub?.id);
    const t0 = Date.now() - 3600_000;
    const origin=directFixture(db,{ownerId:owner,roleKey:'deepseek',text:'路过鼓楼买了一袋糖炒板栗',at:t0});
    const tp = insertTopic({
      topic: { ownerId: owner, conversationKey: `private:${owner}`, title: '老街买栗子', summary: '顺路买了糖炒栗子', importance: 60, tier: 'daily' },
      rows: [
        { id: 101, role: 'user', speaker_id: owner, speaker_name: '朋友', text: '路过鼓楼买了一袋糖炒板栗', fact_text:origin.sourceExcerpt,source_role:origin.roleKey,source_message_id:origin.messageId,source_cache_id:origin.cacheMsgId,attachment_ids:'[]',at:t0 },
        { id: 102, role: 'self', speaker_id: '0', speaker_name: '她', text: '热乎乎的真香呀', at: t0 + 1000 },
      ],
      db,
    });
    assert.equal(tp.ok, true);

    const res = await runDream({
      db,
      force: true,
      ask: async ({ user }) => {
        return JSON.stringify({
          topics: [{ id: tp.id,status:'rewrite',title:'鼓楼买糖炒板栗',summary:'路过鼓楼买了糖炒板栗',keywords:['坚果零食','秋冬甜点'],importance:60 }],
          scenes: [],facts:[],fragments:[],
          reason: 'ok',
        });
      },
    });
    assert.equal(res.ok,true,JSON.stringify(res));
    const aliasHits = search({ q: '坚果零食', ownerId: owner, scope: 'owner', audience: 'owner', db });
    assert.ok(aliasHits.some((r) => r.ref_type === 'topic' && r.ref_id === tp.id));
    assert.equal(res.pages,0,'新兼容梦境入口不凭一段话虚构人物偏好页');
    const pageHits = search({ q: '秋季美食', ownerId: owner, scope: 'owner', audience: 'owner', db });
    assert.ok(pageHits.every(r=>r.ref_type!=='page'),'没有源事实不能产生未经核验的偏好页');
    const snip = extractHitSnippet('鼓楼买糖炒板栗 热乎 【检索词】坚果零食', ['鼓楼'], 20);
    assert.equal(snip.includes('【检索词】'), false);
  } finally {
    env.cleanup();
  }
});

test('readTopic focused window slicing & pure greeting check', () => {
  const env = makeTempEnv();
  try {
    const db = openDb({ file: env.dbFile });
    const owner = '1000000103';
    const baseAt = Date.now() - 500_000;
    const rows = [];
    for (let i = 0; i < 24; i += 1) {
      rows.push({
        id: 200 + i,
        role: i % 2 === 0 ? 'user' : 'self',
        speaker_id: i % 2 === 0 ? owner : '0',
        speaker_name: i % 2 === 0 ? '用户' : '她',
        text: i === 18 ? '重点核对：周六上午九点去杭州东站接人别迟到' : `第${i}条日常寒暄占位消息内容稍微写长一点以便测试切片效果`,
        at: baseAt + i * 1000,
      });
    }
    const tp = insertTopic({ topic: { ownerId: owner, conversationKey: `private:${owner}`, title: '长对话行程', summary: '周末行程', tier: 'daily' }, rows, db });
    const focused = readTopic(tp.id, { maxChars: 500, query: '杭州东站', db });
    assert.equal(focused.focused, true);
    assert.ok(focused.rows.some((r) => r.text.includes('杭州东站')));
    assert.ok(focused.rows.length < 24);
    assert.equal(isPureGreetingQuery('晚安啦'), true);
    assert.equal(isPureGreetingQuery('明天吃大闸蟹'), false);
  } finally {
    env.cleanup();
  }
});

test('MemoryService incremental folding, 2-turn pronoun expansion, greeting silence & non-owner privacy', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lite-svc-opt-'));
  const charDir = path.join(dir, 'characters', 'deepseek', 'memory');
  fs.mkdirSync(charDir, { recursive: true });
  const dbFile = path.join(charDir, 'memory.db');
  const paths = { dataDir: dir, rootDir: dir };
  const cfg = { characterId: 'deepseek', ownerQQ: '1000000201', memory: { dbFile: 'characters/deepseek/memory/memory.db' } };
  let svc = null;
  try {
    svc = new MemoryService(paths, cfg);
    const db = svc.db();
    const owner = '1000000201';
    confirmedFact({ ownerId: owner, kind: 'allergy', label: '过敏:甲壳类', text: '对甲壳类海鲜过敏', privacy: 'private', weight: 5, db });
    confirmedFact({ ownerId: owner, kind: 'like', label: '喜欢:抹茶', text: '喜欢宇治抹茶', privacy: 'normal', weight: 3, db });
    confirmedFact({ ownerId: owner, kind: 'contact', label: '密码', text: '保险箱密码8888', privacy: 'secret', weight: 5, db });
    const t0 = Date.now() - 120_000;
    const tp = insertTopic({
      topic: { ownerId: owner, conversationKey: `private:${owner}`, title: '苏州吃大闸蟹', summary: '探讨阳澄湖大闸蟹店', importance: 75, tier: 'daily' },
      rows: [
        { id: 301, role: 'user', speaker_id: owner, speaker_name: '主人', text: '阳澄湖那家大闸蟹老字号评分很高', at: t0 },
        { id: 302, role: 'self', speaker_id: '0', speaker_name: '她', text: '记下来啦', at: t0 + 1000 },
      ],
      db,
    });
    const sub = ensureSubjectForOwner(owner, { db });
    upsertPage({ subjectId: sub.id, title: '隐私日记', body: '隐藏私密行程', sources: [tp.id], privacy: 'private', db });

    // Turn 1 full static + snippet recall
    const idx1 = svc.buildLightIndex({
      conversationKey: `private:${owner}`,
      queryText: '阳澄湖大闸蟹怎么样',
      audience: 'owner',
      maxChars: 800,
      sessionKey: 'sess-opt-1',
    });
    assert.ok(idx1.includes('［重要事实］'));
    assert.ok(idx1.includes('相关记忆索引'));
    assert.ok(idx1.includes('阳澄湖'));

    // Turn 2 same static memory -> folds static blocks (significant char savings)
    const idx2 = svc.buildLightIndex({
      conversationKey: `private:${owner}`,
      queryText: '那个后来咋样了',
      audience: 'owner',
      maxChars: 800,
      sessionKey: 'sess-opt-1',
      recentUserTexts: ['我在看阳澄湖大闸蟹'],
      historyMessages:[{role:'user',eventText:'阳澄湖大闸蟹怎么样',content:'【现在】2026-12-24\n\n【记忆索引（详情用 memory 工具按需查）】\n'+idx1+'\n\n【当前事件（chat）】\n阳澄湖大闸蟹怎么样'}],
    });
    assert.ok(idx2.includes('同本会话前文，未变更'));
    assert.ok(idx2.includes('相关记忆索引'), '近2轮实体补全应让代词追问召回大闸蟹话题');
    assert.ok(idx2.length < idx1.length, `expected fold char reduction (${idx2.length} < ${idx1.length})`);

    // Pure greeting -> skips dynamic recall cleanly
    const idxGreet = svc.buildLightIndex({
      conversationKey: `private:${owner}`,
      queryText: '晚安！',
      audience: 'owner',
      maxChars: 800,
      sessionKey: 'sess-opt-1',
    });
    assert.equal(idxGreet.includes('相关记忆索引'), false);

    // Content change invalidates fold immediately
    confirmedFact({ ownerId: owner, kind: 'like', label: '喜欢:乌龙茶', text: '最近爱喝乌龙茶', privacy: 'normal', weight: 3, db });
    const idx3 = svc.buildLightIndex({
      conversationKey: `private:${owner}`,
      queryText: '乌龙茶怎么样',
      audience: 'owner',
      maxChars: 800,
      sessionKey: 'sess-opt-1',
    });
    assert.ok(idx3.includes('乌龙茶'), '静态事实变更应立即刷新全量注入');

    // Non-owner privacy boundary via memory tool
    const memTool = createMemoryTool({ memoryService: svc, getConfig: () => cfg });
    const groupSearch = await memTool({ action: 'search', query: '保险箱' }, { conversationKey: 'group:999', isOwner: false });
    assert.equal(JSON.stringify(groupSearch).includes('8888'), false);
    const groupPageSearch = await memTool({ action: 'search', query: '隐私日记' }, { conversationKey: 'group:999', isOwner: false });
    assert.equal(groupPageSearch.pages.some((p) => p.title === '隐私日记'), false);

    // memory-facts alignment: 剥离「都」
    const fts = extractFacts('我对花椒和香菜都过敏');
    assert.ok(fts.some((f) => f.label === '过敏:香菜' && f.text === '对香菜过敏'));
  } finally {
    try { svc?.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
