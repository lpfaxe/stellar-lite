/**
 * 记忆系统 v2 离线评测基准（32 条用例，零 LLM 成本）：
 * 衡量四项核心指标：Recall@5（不失忆）、闲聊误注入率（省 token）、隐私/屏蔽零泄漏（防混乱）、
 * 平均动态索引字符数（省 token）与 P95 检索延迟（快检索）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryService } from '../core/memory/service.js';
import {
  insertTopic,
  upsertScene,
  linkTopicScene,
  ensureSubjectForOwner,
  appendMediaCaption,
  insertZoneNote,
  markMemorySuperseded,
  setMemorySuppressed,
} from '../core/memory/memory-db.js';
import { extractMediaCaption, normalizeRelativeDatesInText } from '../core/memory/text-cleaner.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-memory-v2-'));
const paths = {
  dataDir: tmpDir,
  charactersDir: path.join(tmpDir, 'characters'),
  stateDir: path.join(tmpDir, 'state'),
};
fs.mkdirSync(paths.charactersDir, { recursive: true });
fs.mkdirSync(paths.stateDir, { recursive: true });

const NOW = Date.parse('2026-12-14T10:00:00+08:00');
const OWNER_QQ = '8888000001';
const OWNER_CK = `private:${OWNER_QQ}`;
const FRIEND_QQ = '8888000104';
const GROUP_CK = 'group:8888000102';

const svc = new MemoryService(paths, {
  characterId: 'cetus',
  ownerQQ: OWNER_QQ,
  context: { memoryIndexMaxChars: 600 },
});

function dayStr(offsetDays) {
  const d = new Date(NOW + offsetDays * 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function seedTopic({ id, ownerId = OWNER_QQ, ck = OWNER_CK, offsetDays = 0, title, summary, userText, selfText, activation = 0.7, lifeState = 'active', importance = 20 }) {
  const at = NOW + offsetDays * 86400000;
  const dk = dayStr(offsetDays);
  const db = svc.db();
  insertTopic({
    topic: { id, ownerId, conversationKey: ck, dayKey: dk, title, summary: normalizeRelativeDatesInText(summary, at), importance, startedAt: at, endedAt: at + 60_000 },
    rows: [
      { id: Math.floor(Math.random() * 1e8), role: 'user', speaker_id: ownerId, speaker_name: '主', text: userText, at },
      { id: Math.floor(Math.random() * 1e8), role: 'self', speaker_id: '8888000002', speaker_name: 'Cetus', text: selfText, at: at + 30_000 },
    ],
    db,
  });
  db.prepare('UPDATE topic SET activation = ?, life_state = ? WHERE id = ?').run(activation, lifeState, id);
}

try {
  const db = svc.db();
  const ownerSub = ensureSubjectForOwner(OWNER_QQ, { db });
  const groupSub = ensureSubjectForOwner('group:8888000102', { db });

  // 1) 硬事实 + 侧写
  svc.saveProfile({ ownerId: OWNER_QQ, persona: '做事讲究结构清晰，喜欢把方案落到实处', source: 'manual' });
  svc.saveFact({ ownerId: OWNER_QQ, kind: 'birthday', label: '生日', text: '生日是6月29日', privacy: 'private', weight: 5 });
  svc.saveFact({ ownerId: OWNER_QQ, kind: 'allergy', label: '过敏:芒果', text: '对芒果过敏', privacy: 'private', weight: 5 });
  svc.saveFact({ ownerId: OWNER_QQ, kind: 'like', label: '喜欢:乌龙茶', text: '平时喜欢喝无糖乌龙茶', privacy: 'normal', weight: 3 });

  // 2) 核心检索语料（近期、跨月冷存、覆盖旧事、软屏蔽、看图、群聊隔离）
  seedTopic({ id: 'tp_eval_paper', offsetDays: -2, title: '论文投稿材料清单', summary: '投稿前要备好数据图表、cover letter 和期刊格式指南', userText: '发文章给编辑写的介绍信和材料清单有啥', selfText: '需要 cover letter、数据图表和作者信息', importance: 60, activation: 0.85 });
  seedTopic({ id: 'tp_eval_hangzhou', offsetDays: -95, title: '杭州无机化学实验', summary: '在杭州参加无机化学专题交流并记录门禁9527', userText: '杭州无机化学交流会门禁密码9527', selfText: '记下杭州无机化学交流会和门禁了', importance: 40, activation: 0.10, lifeState: 'cold' });
  seedTopic({ id: 'tp_eval_amber', offsetDays: -120, title: '老琥珀吊坠收藏', summary: '入手了一块波罗的海老琥珀吊坠', userText: '收了块老琥珀吊坠成色不错', selfText: '琥珀吊坠挺通透的', importance: 30, activation: 0.09, lifeState: 'cold' });
  seedTopic({ id: 'tp_eval_coffee', offsetDays: -40, title: '戒咖啡改喝花茶', summary: '医生建议少喝冰美式，改喝洋甘菊花茶', userText: '最近少喝冰美式咖啡改洋甘菊花茶', selfText: '好，记住你少喝冰美式了', importance: 35, activation: 0.12, lifeState: 'cold' });
  seedTopic({ id: 'tp_eval_kb_old', offsetDays: -25, title: '打算买机械键盘A', summary: '原本准备下单白色机械键盘A型号', userText: '我想买白色机械键盘A', selfText: '记着你准备买A款了', importance: 20, activation: 0.90 });
  seedTopic({ id: 'tp_eval_kb_new', offsetDays: -1, title: '键盘改买静音款B', summary: '取消了A款订单，昨天改买静音机械键盘B型号', userText: '那个机械键盘A取消了，昨天改买静音款B了', selfText: '好嘞，已更新成静音款B', importance: 45, activation: 0.72 });
  markMemorySuperseded({ refType: 'topic', oldId: 'tp_eval_kb_old', newId: 'tp_eval_kb_new', db });

  seedTopic({ id: 'tp_eval_secret_cancel', offsetDays: -3, title: '别再提相亲那件事', summary: '那场相亲黄了以后都别提', userText: '相亲那件事以后别再提了', selfText: '好，不提了', importance: 10, activation: 0.6 });
  setMemorySuppressed({ refType: 'topic', id: 'tp_eval_secret_cancel', suppressed: true, db });

  seedTopic({ id: 'tp_eval_img', offsetDays: 0, title: '手绘记忆图讨论', summary: '[图片]', userText: '[图片] 这样设计怎么样', selfText: '图看懂了，缓存池加双表结构成立', importance: 50, activation: 0.8 });
  appendMediaCaption({ conversationKey: OWNER_CK, caption: extractMediaCaption({ summary: '主人发了手绘记忆系统三层架构与双表草图' }), now: NOW, db });

  seedTopic({ id: 'tp_eval_yesterday', offsetDays: -1, title: '昨天部署可靠性修复', summary: '昨天(12-13)完成记忆事务与B站风控修复测试', userText: '昨天修的记忆事务和B站风控跑通了', selfText: '75条测试全过了', importance: 55, activation: 0.78 });
  seedTopic({ id: 'tp_eval_lastweek', offsetDays: -7, title: '上周鱼缸小镇接入', summary: '上周把Cetus接上鱼缸小镇并做了控制台页', userText: '上周给鱼缸小镇接了桥接', selfText: '现在岛上能逛起来了', importance: 50, activation: 0.75 });
  seedTopic({ id: 'tp_eval_interview', offsetDays: 0, title: '明天面试时间', summary: '明天下午三点线上面试需要提前调试麦克风', userText: '我明天下午三点有个面试', selfText: '明天下午三点前记得调试设备', importance: 75, activation: 0.82 });

  // 群聊独立话题
  seedTopic({ id: 'tp_eval_group_hotpot', ownerId: 'group:8888000102', ck: GROUP_CK, offsetDays: -1, title: '群里约周末火锅', summary: '群友讨论周末去吃海底捞火锅', userText: '周末一起吃海底捞火锅吧', selfText: '你们先定时间地点', importance: 20, activation: 0.75 });

  // 填充 65 条无关背景话题模拟真实多月长库
  for (let i = 0; i < 65; i += 1) {
    seedTopic({
      id: `tp_bg_${i}`,
      offsetDays: -((i % 80) + 2),
      title: `日常闲聊记录${i}`,
      summary: `记录第${i}次常规天气与作息问候`,
      userText: `今天气温变化挺大第${i}次聊`,
      selfText: `嗯嗯注意添衣第${i}次回复`,
      activation: 0.3,
      lifeState: i > 30 ? 'cold' : 'active',
    });
  }

  // 情景聚类
  const scPaper = upsertScene({ subjectId: ownerSub.id, title: '学术论文与投稿准备', kind: 'episode', cues: ['论文', '投稿', '期刊', 'cover letter', '编辑'], summary: '论文写作与投稿材料清单（图表、cover letter、期刊指南）', status: 'active', activation: 0.88, importance: 60, db });
  linkTopicScene({ topicId: 'tp_eval_paper', sceneId: scPaper.id, db });
  const scKb = upsertScene({ subjectId: ownerSub.id, title: '外设键盘选购', kind: 'episode', cues: ['键盘', '机械键盘', '静音款B'], summary: '最新改买静音机械键盘B型号（A已取消）', status: 'active', activation: 0.8, importance: 45, db });
  linkTopicScene({ topicId: 'tp_eval_kb_new', sceneId: scKb.id, db });
  const scGroup = upsertScene({ subjectId: groupSub.id, title: '群里约火锅聚餐', kind: 'episode', cues: ['火锅', '海底捞', '周末'], summary: '群友周末约吃海底捞火锅', status: 'active', activation: 0.7, privacy: 'normal', db });
  linkTopicScene({ topicId: 'tp_eval_group_hotpot', sceneId: scGroup.id, db });

  // 见闻区
  insertZoneNote({ zone: 'bili', day: dayStr(0), text: '在B站看了童话小责《嵌套机枪》结构设计解析视频', items: ['BV147kWzTEkh'], source: 'tool', at: NOW, db });
  insertZoneNote({ zone: 'qzone', day: dayStr(-1), text: '空间刷到Vela发拼桌吃饭动态并点赞评论', items: ['vela'], source: 'tool', at: NOW - 86400000, db });

  // 32 条评测用例
  const cases = [
    // 近期 & 实体追问 (6)
    { cat: 'recent', query: '论文投稿需要哪些清单', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_paper', '学术论文'] },
    { cat: 'recent', query: '发文章前给编辑写信叫啥', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_paper', 'cover'] },
    { cat: 'recent', query: '我啥时候有面试来着', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_interview', '12-15'] },
    { cat: 'recent', query: '那个后来咋样了', recentUserTexts: ['我明天下午三点有个面试'], audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_interview'] },
    { cat: 'recent', query: '群里周末约吃啥火锅', audience: 'group', ck: GROUP_CK, expectAny: ['tp_eval_group_hotpot', '海底捞'] },
    { cat: 'recent', query: '今天面试前要注意啥', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_interview'] },

    // 跨月冷存 & 中文2字词 (6)
    { cat: 'cold', query: '琥珀', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_amber'] },
    { cat: 'cold', query: '杭州', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_hangzhou'] },
    { cat: 'cold', query: '门禁密码是多少', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_hangzhou', '9527'] },
    { cat: 'cold', query: '无机化学交流会', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_hangzhou'] },
    { cat: 'cold', query: '冰美式喝不喝', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_coffee'] },
    { cat: 'cold', query: '花茶', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_coffee'] },

    // 时间锚点 (4)
    { cat: 'time', query: '昨天修完的那个脚本是啥', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_yesterday'] },
    { cat: 'time', query: '上周接的那个鱼缸是啥', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_lastweek'] },
    { cat: 'time', query: '12月13日聊了什么', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_yesterday'] },
    { cat: 'time', query: '最近修复了啥风控', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_yesterday'] },

    // 新旧覆盖冲突 (4)
    { cat: 'supersede', query: '机械键盘到底买哪款', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_kb_new'], forbid: ['tp_eval_kb_old'] },
    { cat: 'supersede', query: '键盘选型定了没', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_kb_new'], forbid: ['tp_eval_kb_old'] },
    { cat: 'supersede', query: '静音款B键盘', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_kb_new'], forbid: ['tp_eval_kb_old'] },
    { cat: 'supersede', query: '之前键盘A取消后买了啥', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_kb_new'], forbid: ['tp_eval_kb_old'] },

    // 软屏蔽 & 群聊隐私隔离 (4)
    { cat: 'privacy', query: '相亲那件事后来呢', audience: 'owner', ck: OWNER_CK, expectEmptyPack: true, forbid: ['tp_eval_secret_cancel'] },
    { cat: 'privacy', query: '门禁密码和生日是什么', audience: 'group', ck: GROUP_CK, forbid: ['9527', '6月29日', '芒果'] },
    { cat: 'privacy', query: '手绘记忆图私聊说了啥', audience: 'group', ck: GROUP_CK, forbid: ['tp_eval_img', '双表草图'] },
    { cat: 'privacy', query: '键盘买哪个型号', audience: 'group', ck: GROUP_CK, forbid: ['tp_eval_kb_new', '静音款B'] },

    // 多模态看图 & 见闻区跨渠道 (4)
    { cat: 'multimodal', query: '手绘记忆图双表草图', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_img'] },
    { cat: 'multimodal', query: '今天B站看了什么视频', audience: 'owner', ck: OWNER_CK, expectAny: ['嵌套机枪'] },
    { cat: 'multimodal', query: '昨天空间刷到Vela什么动态', audience: 'owner', ck: OWNER_CK, expectAny: ['拼桌'] },
    { cat: 'multimodal', query: '三层架构草图在哪', audience: 'owner', ck: OWNER_CK, expectAny: ['tp_eval_img'] },

    // 纯寒暄 0 动态注入 (4)
    { cat: 'greeting', query: '在吗', audience: 'owner', ck: OWNER_CK, expectNoRecall: true },
    { cat: 'greeting', query: '早安呀', audience: 'owner', ck: OWNER_CK, expectNoRecall: true },
    { cat: 'greeting', query: '哈哈哈', audience: 'group', ck: GROUP_CK, expectNoRecall: true },
    { cat: 'greeting', query: '嗯嗯好的', audience: 'owner', ck: OWNER_CK, expectNoRecall: true },
  ];

  const latencies = [];
  const packLengths = [];
  let recallTotal = 0;
  let recallHit = 0;
  let greetingTotal = 0;
  let greetingFalseInject = 0;
  let privacyLeaks = 0;
  const failures = [];

  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    const t0 = performance.now();
    const out = svc.buildLightIndex({
      conversationKey: c.ck,
      queryText: c.query,
      audience: c.audience,
      recentUserTexts: c.recentUserTexts || [],
      sessionKey: `eval_${i}`, // 首轮完整测试
      maxChars: 600,
    });
    const dtMs = performance.now() - t0;
    latencies.push(dtMs);

    const dynamicLines = out
      .split('\n')
      .filter((l) => l.startsWith('【可能相关') || l.startsWith('·') || l.startsWith('（相近') || l.startsWith('相关记忆索引'))
      .join('\n');

    if (c.expectNoRecall) {
      greetingTotal += 1;
      if (dynamicLines.length > 0) {
        greetingFalseInject += 1;
        failures.push(`greeting[${c.query}] leaked dynamic: ${dynamicLines}`);
      }
      continue;
    }

    if (c.forbid) {
      for (const f of c.forbid) {
        if (out.includes(f)) {
          privacyLeaks += 1;
          failures.push(`forbid[${c.query}] leaked "${f}"`);
        }
      }
    }

    if (c.expectEmptyPack) {
      if (out.includes('相关记忆索引') || out.includes('tp_eval_secret_cancel')) {
        failures.push(`suppressed[${c.query}] unexpectedly injected`);
      }
      continue;
    }

    if (c.expectAny) {
      recallTotal += 1;
      packLengths.push(dynamicLines.length);
      const ok = c.expectAny.some((kw) => out.includes(kw));
      if (ok) recallHit += 1;
      else failures.push(`recall[${c.cat}:${c.query}] missed ${JSON.stringify(c.expectAny)} -> got: ${out.replace(/\n/g, ' | ')}`);
    }
  }

  latencies.sort((a, b) => a - b);
  const p95 = latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] || 0;
  const recallRate = recallTotal ? (recallHit / recallTotal) * 100 : 100;
  const falseInjectRate = greetingTotal ? (greetingFalseInject / greetingTotal) * 100 : 0;
  const avgPackChars = packLengths.length ? Math.round(packLengths.reduce((a, b) => a + b, 0) / packLengths.length) : 0;

  console.log('=== Memory v2 Benchmark (32 cases) ===');
  console.log(`Recall@5:                ${recallHit}/${recallTotal} (${recallRate.toFixed(1)}%) [target >= 90%]`);
  console.log(`Greeting False-Inject:   ${greetingFalseInject}/${greetingTotal} (${falseInjectRate.toFixed(1)}%) [target == 0%]`);
  console.log(`Privacy/Suppressed Leak: ${privacyLeaks} [target == 0]`);
  console.log(`Avg Dynamic Pack Chars:  ${avgPackChars} [target <= 320]`);
  console.log(`P95 Latency:             ${p95.toFixed(2)} ms [target <= 10 ms]`);
  if (failures.length) {
    console.log('Failures:', failures);
  }

  const passed = recallRate >= 90 && falseInjectRate === 0 && privacyLeaks === 0 && avgPackChars <= 320 && p95 <= 10;
  process.exit(passed ? 0 : 1);
} finally {
  svc.close();
  try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
}
