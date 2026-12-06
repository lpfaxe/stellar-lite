import { buildStaticPersonaBlock } from '../persona/index.js';
import { readSafetyBoundary } from '../security/safety-policy.js';
import { closurePromptBlock, assessConversationClosure } from '../social-v2/index.js';

export function estimateTokens(text) {
  const s = String(text || '');
  // 中英混排保守估算：中文约 1.5 char/token，英文约 4 char/token
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  const nonCjk = s.length - cjk;
  return Math.ceil(cjk * 0.72 + nonCjk * 0.3);
}

/**
 * 构建完全静态的 System Prompt 前缀（每次对话与同一平台下字节不变，最大化 KV-Cache 命中）：
 * 1) 角色卡 + 身份底座
 * 2) 安全边界
 * 3) 工具表极简总览（按需调用 tool_help 查阅具体用法与规则）
 */
export function buildStaticSystemPrompt({ paths, cfg, toolOverviewText = '', biliSelf = null, qqSelf = null } = {}) {
  const persona = buildStaticPersonaBlock({ paths, cfg, biliSelf, qqSelf });
  const safety = readSafetyBoundary(paths);

  const systemText = [
    '【角色卡】',
    persona.text,
    '',
    '【安全边界】',
    safety.trim(),
    '',
    '【工具表总览（详规按需调用 tool_help）】',
    toolOverviewText.trim(),
  ].join('\n').trim();

  const safetyTrim = safety.trim();
  const toolTrim = toolOverviewText.trim();
  return {
    systemText,
    sections: {
      personaText: persona.text,
      safetyText: safetyTrim,
      toolOverviewText: toolTrim,
    },
    breakdown: {
      personaChars: persona.text.length,
      personaEstTokens: estimateTokens(persona.text),
      safetyChars: safetyTrim.length,
      safetyEstTokens: estimateTokens(safetyTrim),
      toolOverviewChars: toolTrim.length,
      toolOverviewEstTokens: estimateTokens(toolTrim),
      systemChars: systemText.length,
      systemEstTokens: estimateTokens(systemText),
    },
  };
}

/**
 * 构建当次唤醒的用户消息动态载荷：
 * - 极轻记忆索引（默认 <= 350 字，按群聊/私聊隐私级过滤）
 * - 当前触发事件（极简摘要，避免无消息导致每句话空跑一轮 read）
 * - QQ 二代仿真紧凑状态行（仅 QQ 会话附带）
 */
export function buildEventUserTurn({
  cfg,
  memoryService,
  socialStore,
  inboxStore = null,
  sessionKey = '',
  conversationKey = '',
  audience = 'group',
  eventType = 'chat',
  eventSummary = '',
  queryText = '',
  sessionSummary = '',
  selfId = '',
} = {}) {
  const maxMemChars = Number(cfg.context?.memoryIndexMaxChars) || 600;
  const memIndex = memoryService
    ? memoryService.buildLightIndex({
        conversationKey: conversationKey || sessionKey,
        queryText: queryText || eventSummary,
        audience,
        maxChars: maxMemChars,
        selfId,
      })
    : '';

  const blocks = [];
  if (sessionSummary) {
    blocks.push(`【前情摘要】\n${sessionSummary}`);
  }
  if (memIndex) {
    blocks.push(`【记忆索引（详情用 memory 工具按需查）】\n${memIndex}`);
  }

  if (socialStore && conversationKey && (conversationKey.startsWith('group:') || conversationKey.startsWith('private:'))) {
    const st = socialStore.get(conversationKey);
    const unread = Array.isArray(st.unread) ? st.unread : [];
    const wc = st.wakeConfig || {};
    const assess = assessConversationClosure({
      key: conversationKey,
      kind: conversationKey.startsWith('private:') ? 'private' : 'group',
      messages: st.recentMessages || [],
      unread,
      lastAiReplyAt: st.lastAiReplyAt || 0,
    });
    const closureLine = closurePromptBlock(assess, { record: st.closure });
    const latestUnread = unread.slice(-5).map((m) =>
      `[seq=${m.seq} mid=${m.messageId || '-'}] ${m.sender}(${m.userId || '-'}): ${String(m.plain || m.text || '').slice(0, 180)}`,
    );
    const socialBits = [
      `【QQ 会话状态】key=${conversationKey} | 会话令牌=${st.agentToken} | 未读=${unread.length} | readThroughSeq=${st.readThroughSeq} | 模式=${wc.mode || 'sleep'}`,
      st.activeTopic ? `进行中话题=${st.activeTopic}` : '',
      st.pendingThought ? `待说想法=${st.pendingThought}` : '',
      closureLine ? closureLine.replace(/\n+/g, ' ') : '',
      latestUnread.length ? `最新未读：\n${latestUnread.join('\n')}` : '',
      '提示：回话用 qq(action="reply_and_finish")（一步回完并收尾最省轮次）或 qq(action="send")；回复节奏约 7 成发单条（messages:["一句"]），约 3 成在真有转折补充时发两条，自然交错别固定每轮两句。私聊回最新一句不要传 replyToMessageId！图片调 images(messageId)，收表情直接 sticker_collect(messageId)，文件附件调 read_file(messageId)；不主动发说说或外发动态，仅在主人明确要求时操作；失败时用真人口吻自然说，禁说接口/SSRF/内网等术语。',
    ].filter(Boolean);
    blocks.push(socialBits.join('\n'));
  }

  let inboxSnapText = '';
  if (inboxStore && cfg?.inbox?.enabled !== false && eventType !== 'inbox:triage') {
    const windowMs = Math.max(1, Number(cfg?.inbox?.snapshotMinutes) || 10) * 60_000;
    const snap = inboxStore.getSnapshot({
      windowMs,
      limit: Math.max(1, Number(cfg?.inbox?.snapshotMaxItems) || 12),
      audience,
      conversationKey: conversationKey || sessionKey,
    });
    if (snap?.text) {
      inboxSnapText = snap.text;
      blocks.push(snap.text);
    }
  }

  const cleanEventText = `[${eventType}] ${String(eventSummary || queryText || '').trim()}`;
  blocks.push(`【当前事件（${eventType}）】\n${String(eventSummary || queryText || '').trim()}`);
  const userText = blocks.join('\n\n').trim();
  // persistedUserText 仅保留干净事件原文，不把动态记忆索引与 QQ 状态块持久化进历史重复扣费
  const persistedUserText = sessionSummary && !userText.includes(sessionSummary)
    ? `${cleanEventText}`
    : cleanEventText;
  return {
    userText,
    persistedUserText,
    memIndexText: memIndex,
    memIndexChars: memIndex.length,
    memIndexEstTokens: estimateTokens(memIndex),
    userChars: userText.length,
    userEstTokens: estimateTokens(userText),
    inboxSnapChars: inboxSnapText.length,
    inboxSnapEstTokens: estimateTokens(inboxSnapText),
  };
}

export function inspectContextBreakdown({ paths, cfg, registry, memoryService, socialStore, inboxStore = null, sessionStore, sessionKey = 'owner:private' } = {}) {
  const staticPack = buildStaticSystemPrompt({
    paths,
    cfg,
    toolOverviewText: registry ? registry.overviewText() : '',
  });
  const toolSchemas = registry ? registry.openAiTools() : [];
  const toolSchemaStr = JSON.stringify(toolSchemas);
  const toolSchemaChars = toolSchemaStr.length;
  const toolSchemaEstTokens = estimateTokens(toolSchemaStr);
  const sess = sessionStore ? sessionStore.load(sessionKey) : { messages: [], summary: '' };
  const audience = sessionKey.startsWith('owner:') ? 'owner' : 'group';
  const dyn = buildEventUserTurn({
    cfg,
    memoryService,
    socialStore,
    inboxStore,
    sessionKey,
    conversationKey: sessionKey.replace(/^qq:/, ''),
    audience,
    eventType: 'preview',
    eventSummary: '（上下文预算预览样例消息）',
    sessionSummary: sess.summary,
  });

  const historyStr = JSON.stringify(sess.messages || []);
  const historyChars = historyStr.length;
  const historyEstTokens = estimateTokens(historyStr);
  const totalEstTokens = staticPack.breakdown.systemEstTokens + toolSchemaEstTokens + dyn.userEstTokens + historyEstTokens;

  return {
    sessionKey,
    alwaysLoaded: ['角色卡', '安全边界', '静态工具表'],
    onDemand: ['记忆正文/侧写/见闻', '工具详细文档(tool_help)', 'B站/QQ历史详情', '记事本/文件柜'],
    segments: [
      { id: 'persona', label: '角色卡（常驻）', chars: staticPack.breakdown.personaChars, estTokens: staticPack.breakdown.personaEstTokens, mode: 'static' },
      { id: 'safety', label: '安全边界（常驻）', chars: staticPack.breakdown.safetyChars, estTokens: staticPack.breakdown.safetyEstTokens, mode: 'static' },
      { id: 'toolOverview', label: '工具总览（常驻）', chars: staticPack.breakdown.toolOverviewChars, estTokens: staticPack.breakdown.toolOverviewEstTokens, mode: 'static' },
      { id: 'toolSchema', label: `工具 Schema（${toolSchemas.length} 个统一网关）`, chars: toolSchemaChars, estTokens: toolSchemaEstTokens, mode: 'static' },
      { id: 'memoryIndex', label: '轻记忆索引（每轮上限）', chars: dyn.memIndexChars, estTokens: dyn.memIndexEstTokens, mode: 'dynamic' },
      { id: 'history', label: `当前会话窗口（${(sess.messages || []).length} 条）`, chars: historyChars, estTokens: historyEstTokens, mode: 'dynamic' },
    ],
    totalEstTokens,
    systemPrefixPreview: staticPack.systemText,
    userTurnPreview: dyn.userText,
  };
}
