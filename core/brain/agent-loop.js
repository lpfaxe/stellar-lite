import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../config.js';
import { buildStaticSystemPrompt, buildEventUserTurn } from './context-assembler.js';
import { prepareHistoryForModel } from './session-store.js';
import { extractMediaCaption } from '../memory/text-cleaner.js';
import { ownerIdForKey } from '../memory/memory-db.js';

const READONLY_ACTIONS_BY_TOOL = {
  memory: new Set(['regions', 'catalog', 'search', 'read_topic', 'pages', 'read_page', 'scenes', 'read_scene', 'facts_list', 'profiles', 'zone_notes', 'inbox', 'inbox_stats']),
  web: new Set(['search', 'fetch', 'status']),
  notepad: new Set(['list', 'read']),
  rss: new Set(['list', 'check']),
  media: new Set(['list', 'doc_read', 'pdf_check', 'pdf_outline', 'pdf_read', 'spill_read', 'audio_status']),
};

function isReadOnlyToolCall(toolName, args = {}) {
  if (toolName === 'tool_help') return true;
  let effectiveTool = toolName;
  let effectiveAction = String(args?.action || '').trim().toLowerCase();
  if (toolName === 'tool_use') {
    effectiveTool = String(args?.tool || '').trim();
    if (effectiveTool === 'tool_help') return true;
    effectiveAction = String(args?.action || args?.params?.action || '').trim().toLowerCase();
  }
  const allowSet = READONLY_ACTIONS_BY_TOOL[effectiveTool];
  return Boolean(allowSet && allowSet.has(effectiveAction));
}

export class AgentLoop {
  constructor({ paths, getConfig, memoryService, socialStore, inboxStore = null, spillStore = null, sessionStore, usageLedger, turnTraceStore, registry, llmClient, logger, getBiliSelf, getQqSelf, isStopped, outboxPush, mind = null }) {
    this.paths = paths;
    this.getConfig = getConfig;
    this.memoryService = memoryService;
    this.socialStore = socialStore;
    this.inboxStore = inboxStore;
    this.spillStore = spillStore;
    this.sessionStore = sessionStore;
    this.usageLedger = usageLedger;
    this.turnTraceStore = turnTraceStore || null;
    this.registry = registry;
    this.llmClient = llmClient;
    this.logger = logger;
    this.getBiliSelf = getBiliSelf || (() => null);
    this.getQqSelf = getQqSelf || (() => null);
    this.isStopped = isStopped || (() => false);
    this.outboxPush = outboxPush || null;
    this.mind = mind || null;
    this.lastFailureFile = paths?.stateDir ? path.join(paths.stateDir, 'last-turn-failure.json') : '';
    this.seenToolDocs = new Map();
    // 回合结束钩子：让自主引擎知道这一轮有没有真的做事，也让真实对话把退避清零。
    this.onTurnEnd = null;
  }

  getLastFailure() {
    if (!this.lastFailureFile || !fs.existsSync(this.lastFailureFile)) return null;
    try {
      const data = JSON.parse(fs.readFileSync(this.lastFailureFile, 'utf8'));
      return data && data.error ? data : null;
    } catch {
      return null;
    }
  }

  _writeLastFailure(record) {
    if (!this.lastFailureFile) return;
    try {
      atomicWriteJson(this.lastFailureFile, record);
    } catch {}
  }

  _clearLastFailure() {
    if (!this.lastFailureFile || !fs.existsSync(this.lastFailureFile)) return;
    try {
      fs.unlinkSync(this.lastFailureFile);
    } catch {}
  }

  async run({
    sessionKey = 'console:chat',
    conversationKey = '',
    category = 'other',
    audience = 'owner',
    isOwner = true,
    trusted = true,
    peerId = '',
    ownerChat = false,
    eventType = 'chat',
    eventSummary = '',
    queryText = '',
    autonomySelf = false,
    executionSource = '',
    workItemId = '',
    workRunId = '',
    deadlineAt = 0,
    maxCostCny = 0,
    abortCheck = null,
    extraImages = [],
    maxRounds,
    toolsEnabled = true,
    inboxIds = [],
    inboxTriage = false,
  } = {}) {
    const cfg = this.getConfig();
    if (this.isStopped()) {
      return { ok: false, blocked: true, reason: '系统处于紧急停止状态，已拒绝唤醒大模型' };
    }
    if (cfg.runMode === 'minimal' && category !== 'qq' && sessionKey !== 'console:chat') {
      return { ok: false, blocked: true, reason: '当前处于最低限度模式，跳过非 QQ 主动唤醒' };
    }

    const budgetCheck = this.usageLedger.checkBudget(category, peerId, { ownerChat: ownerChat === true });
    if (!budgetCheck.allowed) {
      return { ok: false, blocked: true, reason: budgetCheck.reason, silent: Boolean(budgetCheck.silent) };
    }

    const biliSelf = this.getBiliSelf();
    const qqSelf = this.getQqSelf();
    const { systemText, breakdown } = buildStaticSystemPrompt({
      paths: this.paths,
      cfg,
      toolOverviewText: toolsEnabled ? this.registry.overviewText() : '这一轮没有工具可用，只能用自己的话直接回答，不要要求做事、也不要假装已经做了。',
      biliSelf,
      qqSelf,
    });
    const tools = toolsEnabled ? this.registry.openAiTools() : [];
    const sess = this.sessionStore.load(sessionKey);
    const recentUserTexts = (sess.messages || [])
      .filter((m) => m && m.role === 'user')
      .slice(-2)
      .map((m) => (typeof m.content === 'string' ? m.content : (Array.isArray(m.content) ? m.content.filter((c) => c?.type === 'text').map((c) => c.text).join(' ') : '')))
      .filter(Boolean);

    const { userText, persistedUserText } = buildEventUserTurn({
      cfg,
      paths: this.paths,
      memoryService: this.memoryService,
      socialStore: this.socialStore,
      inboxStore: toolsEnabled ? this.inboxStore : null,
      sessionKey,
      conversationKey,
      audience,
      peerId,
      eventType,
      eventSummary,
      queryText,
      sessionSummary: sess.summary,
      selfId: qqSelf?.uin || '',
      recentUserTexts,
      mind: this.mind,
      autonomySelf: Boolean(autonomySelf),
    });

    const userContent = Array.isArray(extraImages) && extraImages.length
      ? [
          { type: 'text', text: userText },
          ...extraImages.slice(0, 4).map((url) => ({ type: 'image_url', image_url: { url } })),
        ]
      : userText;

    // 历史中超过最近几轮的长工具输出按水桶批处理边界折叠（保持多轮 KV-Cache 前缀恒定），大幅降低重复 Token 消耗
    const preparedHistory = prepareHistoryForModel(sess.messages || [], { keepRecentToolTurns: 2, collapseThreshold: 400, bucketSize: 3 });
    const messages = [
      { role: 'system', content: systemText },
      ...preparedHistory,
      { role: 'user', content: userContent },
    ];

    // 磁盘持久化仅存干净的事件原文，不把每次动态生成的记忆索引与状态块写进历史
    const persistedUserMsg = {
      role: 'user',
      at: Date.now(),
      content: Array.isArray(extraImages) && extraImages.length
        ? `${persistedUserText}\n[附带 ${extraImages.length} 张图片]`
        : persistedUserText,
    };

    const roundsCap = Math.max(1, Math.min(20, Number(maxRounds || cfg.model?.maxToolRounds || 10)));
    const highWater = Number(cfg.context?.highWaterMsgs) || 40;
    const lowWater = Number(cfg.context?.lowWaterMsgs) || 14;
    const newPersisted = [persistedUserMsg];
    let persistedIdx = 0;
    const flushPersisted = () => {
      if (persistedIdx >= newPersisted.length) return;
      const chunk = newPersisted.slice(persistedIdx);
      persistedIdx = newPersisted.length;
      this.sessionStore.appendMessages(sessionKey, chunk, { highWater, lowWater });
    };
    // REL-2: 回合开始先落盘本轮 user 消息，避免崩溃/异常导致整轮对话丢失
    flushPersisted();

    const toolTrace = [];
    const roundRecords = [];
    const totalUsage = { cacheMiss: 0, cacheHit: 0, cacheWrite: 0, output: 0 };
    let totalCostCny = 0;
    let llmAttempts = 0;
    let finalAssistant = null;
    let usedModel = cfg.model?.model || 'dsv4.1';
    let qqReplied = false;
    const turnExplicitMemoryIds = new Set();
    const turnReadMemoryIds = new Set();
    const turnReplyTexts = [];
    const turnVisionLabels = [];
    let turnReplySummary = '';

    if (!this.seenToolDocs.has(sessionKey)) {
      if (this.seenToolDocs.size >= 200) {
        const oldest = this.seenToolDocs.keys().next().value;
        if (oldest !== undefined) this.seenToolDocs.delete(oldest);
      }
      this.seenToolDocs.set(sessionKey, new Set());
    }
    const sessionSeenTools = this.seenToolDocs.get(sessionKey);

    // M3：工作运行的单次预算由宿主钉死；每个模型轮和每批工具前都重新检查。
    const workRunGuard = () => {
      if (Number(deadlineAt) > 0 && Date.now() >= Number(deadlineAt)) {
        return { code: 'work_deadline_exceeded', reason: '工作运行已超过单次时长预算', deadlineExceeded: true };
      }
      if (Number(maxCostCny) > 0 && totalCostCny >= Number(maxCostCny)) {
        return { code: 'work_cost_cap_exceeded', reason: '工作运行已达到单次费用预算', costExceeded: true };
      }
      if (typeof abortCheck === 'function') {
        let abort = false;
        try { abort = Boolean(abortCheck()); } catch { abort = true; }
        if (abort) return { code: 'work_aborted', reason: '工作运行收到宿主的取消或暂停信号' };
      }
      return null;
    };
    const haltForWorkGuard = (guard) => {
      flushPersisted();
      return {
        ok: false, blocked: true, sessionKey, code: guard.code, reason: guard.reason,
        deadlineExceeded: guard.deadlineExceeded === true, costExceeded: guard.costExceeded === true,
        toolCalls: toolTrace.length, toolTrace, rounds: roundRecords.length, costCny: Number(totalCostCny.toFixed(6)),
      };
    };
    const initialWorkGuard = workRunGuard();
    if (initialWorkGuard) return { ok: false, blocked: true, ...initialWorkGuard, workNotStarted: true };

    try {
      for (let round = 0; round < roundsCap; round += 1) {
        // 急停不只挡入口：慢回合进行中写入急停后，在下一模型轮之前立刻中止。
        if (this.isStopped()) {
          flushPersisted();
          return { ok: false, blocked: true, reason: '系统处于紧急停止状态，已中止本轮', sessionKey, toolTrace, costCny: Number(totalCostCny.toFixed(6)) };
        }
        const roundGuard = workRunGuard();
        if (roundGuard) return haltForWorkGuard(roundGuard);
        if (round > 0) {
          const midBudget = this.usageLedger.checkBudget(category, peerId, { ownerChat: ownerChat === true });
          if (!midBudget.allowed) {
            flushPersisted();
            return {
              ok: false,
              blocked: true,
              budgetExceededInLoop: true,
              sessionKey,
              reason: midBudget.reason,
              silent: Boolean(midBudget.silent),
              toolTrace,
              costCny: Number(totalCostCny.toFixed(6)),
            };
          }
        }

        let resp;
        try {
          resp = await this.llmClient.chat({ messages, tools });
        } catch (err) {
          const lastMsg = messages[messages.length - 1];
          const hasVision = Array.isArray(lastMsg?.content) && lastMsg.content.some((p) => p?.type === 'image_url');
          if (hasVision) {
            this.logger?.warn('brain', 'vision.fallback', { sessionKey, error: err?.message ?? String(err) });
            messages[messages.length - 1] = {
              role: 'user',
              content: '[系统提示] 当前模型接口暂不支持直接查看图片，请用真人口吻自然说明自己看不了图（不要说接口/模型报错等技术术语）。',
            };
            resp = await this.llmClient.chat({ messages, tools });
          } else {
            throw err;
          }
        }
        llmAttempts += Number(resp.attempts) || 1;
        usedModel = resp.model || usedModel;
        const rec = this.usageLedger.record({
          sessionKey,
          category,
          peerId,
          ownerChat: ownerChat === true,
          model: usedModel,
          usage: resp.usage,
        });
        totalCostCny += rec.costCny;
        totalUsage.cacheMiss += rec.buckets.cacheMiss;
        totalUsage.cacheHit += rec.buckets.cacheHit;
        totalUsage.cacheWrite += rec.buckets.cacheWrite;
        totalUsage.output += rec.buckets.output;
        roundRecords.push({
          round: round + 1,
          attempts: Number(resp.attempts) || 1,
          cacheHit: rec.buckets.cacheHit,
          cacheMiss: rec.buckets.cacheMiss,
          output: rec.buckets.output,
          costCny: rec.costCny,
        });

        const assistantMsg = resp.message;
        messages.push(assistantMsg);
        newPersisted.push(assistantMsg);
        finalAssistant = assistantMsg;

        const toolCalls = Array.isArray(assistantMsg.tool_calls) ? assistantMsg.tool_calls : [];
        if (!toolCalls.length) {
          flushPersisted();
          break;
        }

        const pendingVisionImages = [];

        const ctx = {
          sessionKey,
          conversationKey,
          category,
          audience,
          isOwner: Boolean(isOwner),
          trusted: Boolean(trusted),
          autonomySelf: Boolean(autonomySelf),
          executionSource: String(executionSource || '') || (autonomySelf ? 'autonomy' : ''),
          workItemId: String(workItemId || ''),
          workRunId: String(workRunId || ''),
          inboxTriage: Boolean(inboxTriage),
          peerId,
        };
        const parsedCalls = toolCalls.map((tc) => {
          const toolName = String(tc.function?.name || '');
          let args = {};
          try {
            args = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
          } catch {
            args = { __parseError: tc.function?.arguments || '' };
          }
          return { tc, toolName, args };
        });

        const execOne = async ({ tc, toolName, args }) => {
          const startedAt = Date.now();
          let outputText = '';
          let toolOk = true;
          const localVision = [];
          try {
            if (this.isStopped()) throw new Error('系统处于紧急停止状态，已拒绝本次工具调用');
            const rawRes = await this.registry.execute(toolName, args, ctx);
            const effectiveTool = toolName === 'tool_use' ? String(args?.tool || '').trim() : toolName;
            const effectiveAction = String(args?.action || args?.params?.action || '').toLowerCase();
            if (effectiveTool === 'qq' && ['send', 'reply_and_finish', 'send_image', 'sticker_send', 'share_card'].includes(effectiveAction)) {
              const p = args?.params && typeof args.params === 'object' ? args.params : args;
              const rawTarget = String(
                p?.key
                || p?.target
                || (p?.groupId || p?.group_id ? `group:${String(p.groupId || p.group_id).trim()}` : ''),
              ).trim();
              const normTarget = rawTarget.replace(/^(group|private)_(\d{4,15})$/i, (_, pre, id) => `${pre.toLowerCase()}:${id}`);
              if (!conversationKey || !normTarget || normTarget === conversationKey) {
                qqReplied = true;
              }
              if (['send', 'reply_and_finish'].includes(effectiveAction)) {
                if (Array.isArray(p?.usedMemoryIds)) {
                  for (const mid of p.usedMemoryIds) {
                    const s = String(mid || '').trim();
                    if (s) turnExplicitMemoryIds.add(s);
                  }
                }
                const sentList = p?.messages !== undefined ? (Array.isArray(p.messages) ? p.messages : [p.messages]) : (p?.text ? [p.text] : []);
                for (const line of sentList) {
                  const s = String(line || '').trim();
                  if (s) turnReplyTexts.push(s);
                }
                if (p?.summary) turnReplySummary = String(p.summary);
              }
            } else if (effectiveTool === 'memory') {
              const p = args?.params && typeof args.params === 'object' ? args.params : args;
              if ((effectiveAction === 'read_topic' || effectiveAction === 'read_scene') && rawRes?.found) {
                const rid = String(p?.topicId || p?.sceneId || p?.id || '').trim();
                if (rid) {
                  turnReadMemoryIds.add(rid);
                  this.memoryService?.recordTurnRecalledIds?.(conversationKey, [rid]);
                }
              } else if (effectiveAction === 'search' && rawRes && typeof rawRes === 'object') {
                const foundIds = [
                  ...(Array.isArray(rawRes.topics) ? rawRes.topics.map((t) => t?.ref_id) : []),
                  ...(Array.isArray(rawRes.scenes) ? rawRes.scenes.map((s) => s?.id) : []),
                ].filter(Boolean);
                if (foundIds.length) this.memoryService?.recordTurnRecalledIds?.(conversationKey, foundIds);
              }
            } else if (effectiveTool === 'bili' && effectiveAction === 'share_to_qq') {
              if (rawRes && typeof rawRes === 'object' && rawRes.ok === true && !rawRes.dryRun && !rawRes.pendingApproval) {
                const sharedTo = String(rawRes.sharedTo || '').trim();
                if (!conversationKey || !sharedTo || sharedTo === conversationKey) {
                  qqReplied = true;
                }
              }
            }
            let res = rawRes;
            if (rawRes && typeof rawRes === 'object' && Array.isArray(rawRes.__visionImages) && rawRes.__visionImages.length) {
              for (const vi of rawRes.__visionImages.slice(0, 4)) {
                if (vi?.base64 && vi?.mime) localVision.push(vi);
              }
              const { __visionImages: _stripped, ...rest } = rawRes;
              res = rest;
            }

            let rulePrefix = '';
            if (effectiveTool && effectiveTool !== 'tool_help' && !sessionSeenTools.has(effectiveTool)) {
              sessionSeenTools.add(effectiveTool);
              const tip = this.registry.firstUseNotice(effectiveTool);
              if (tip) rulePrefix = `${tip}\n---\n`;
            }
            outputText = rulePrefix + (typeof res === 'string' ? res : JSON.stringify(res, null, 2));
          } catch (err) {
            toolOk = false;
            outputText = `工具执行失败（${toolName}）：${err?.message ?? String(err)}`;
          }
          return { tc, toolName, args, startedAt, durationMs: Date.now() - startedAt, outputText, toolOk, localVision };
        };

        const canParallel = parsedCalls.length > 1 && parsedCalls.every((c) => isReadOnlyToolCall(c.toolName, c.args));
        if (parsedCalls.length > 0) {
          const preToolGuard = workRunGuard();
          if (preToolGuard) return haltForWorkGuard(preToolGuard);
        }
        const executed = canParallel
          ? await Promise.all(parsedCalls.map(execOne))
          : await (async () => {
              const arr = [];
              for (const c of parsedCalls) {
                const sequentialGuard = workRunGuard();
                if (sequentialGuard) return haltForWorkGuard(sequentialGuard);
                arr.push(await execOne(c));
              }
              return arr;
            })();

        for (const item of executed) {
          for (const vi of item.localVision) {
            if (pendingVisionImages.length < 4) pendingVisionImages.push(vi);
          }
          let truncatedOutput = item.outputText;
          if (item.outputText.length > 18000 && this.spillStore) {
            try {
              const sp = this.spillStore.write(item.outputText, {
                tool: item.toolName,
                action: String(item.args?.action || ''),
              });
              truncatedOutput = `${item.outputText.slice(0, 12000)}\n…[完整结果共 ${sp.totalChars} 字已落盘，spillId="${sp.id}"；如需查看后续内容请调用 media(action="spill_read", id="${sp.id}", offset=12000, maxChars=8000)]`;
            } catch {
              truncatedOutput = item.outputText.slice(0, 24000) + '\n…[truncated]';
            }
          } else if (item.outputText.length > 24000) {
            truncatedOutput = item.outputText.slice(0, 24000) + '\n…[truncated]';
          }
          if (category === 'qq' && round === roundsCap - 2 && !qqReplied) {
            truncatedOutput += '\n[系统提示：即将到达本轮步数上限，请立即基于已有信息调用 qq(action="reply_and_finish") 回复对方，不要继续调用检索工具]';
          }
          toolTrace.push({
            round: round + 1,
            tool: item.toolName,
            action: String(item.args?.action || ''),
            args: item.args,
            ok: item.toolOk,
            durationMs: item.durationMs,
            resultChars: truncatedOutput.length,
            preview: truncatedOutput.slice(0, 240),
          });
          this.logger?.info('tools', 'tool.exec', { sessionKey, tool: item.toolName, action: item.args?.action || '', ok: item.toolOk, durationMs: item.durationMs });

          const toolMsg = {
            role: 'tool',
            tool_call_id: item.tc.id,
            content: truncatedOutput,
          };
          messages.push(toolMsg);
          newPersisted.push(toolMsg);
        }

        // 真多模态看图：当前回合临时喂给模型 image_url，历史持久化只记紧凑文本，防止 base64 反复重发烧钱
        if (pendingVisionImages.length) {
          for (const vi of pendingVisionImages) turnVisionLabels.push(vi.label || 'image');
          messages.push({
            role: 'user',
            content: [
              { type: 'text', text: `[多模态看图] 工具返回了 ${pendingVisionImages.length} 张图片，请直接查看画面内容后继续回复或执行动作：` },
              ...pendingVisionImages.map((vi) => ({
                type: 'image_url',
                image_url: { url: `data:${vi.mime};base64,${vi.base64}` },
              })),
            ],
          });
          newPersisted.push({
            role: 'user',
            content: `[已查看 ${pendingVisionImages.length} 张图片：${pendingVisionImages.map((v) => v.label || 'image').join('、')}]`,
          });
        }
        // 每完成一轮工具执行即增量落盘，避免后续轮次崩溃丢数据
        flushPersisted();
      }
    } catch (err) {
      flushPersisted();
      const failure = {
        at: Date.now(),
        sessionKey,
        category,
        conversationKey,
        code: String(err?.code || 'model.upstream_failed'),
        status: Number(err?.status) || 0,
        attempts: llmAttempts + (Number(err?.attempts) || 0),
        error: err?.message ?? String(err),
        hint: String(err?.hint || '模型调用失败，检查 API Key/网络/额度后可重试'),
      };
      this._writeLastFailure(failure);
      this.logger?.error('brain', 'turn.failed', failure);
      if (category === 'qq' && conversationKey && !qqReplied && typeof this.outboxPush === 'function') {
        try {
          this.outboxPush({
            key: conversationKey,
            text: '我这边接口抽风了，稍等我再回你',
            error: failure.error,
            executionPrincipal: autonomySelf ? 'autonomy' : 'owner',
          });
        } catch {}
      }
      if (typeof this.onTurnEnd === 'function') {
        try {
          this.onTurnEnd({
            ok: false,
            sessionKey,
            conversationKey,
            autonomySelf: Boolean(autonomySelf),
            workRunId: String(workRunId || ''),
            toolCalls: toolTrace.length,
            meaningfulToolCalls: 0,
            error: failure.error,
          });
        } catch (hookErr) {
          this.logger?.warn('brain', 'turn.end_hook.failed', { error: hookErr?.message || String(hookErr) });
        }
      }
      return {
        ok: false,
        sessionKey,
        code: failure.code,
        status: failure.status,
        attempts: failure.attempts,
        error: failure.error,
        hint: failure.hint,
        toolTrace,
        costCny: Number(totalCostCny.toFixed(6)),
      };
    }

    flushPersisted();
    this._clearLastFailure();

    // v8 引用回写与看图语义留痕（严格包裹 try/catch，绝不阻塞或破坏正常回复）
    if (this.memoryService && conversationKey) {
      const combinedReply = turnReplyTexts.join(' ').trim() || String(finalAssistant?.content || '').trim();
      if (qqReplied || combinedReply || turnExplicitMemoryIds.size || turnReadMemoryIds.size) {
        try {
          this.memoryService.creditTurnUsage?.({
            conversationKey,
            ownerId: ownerIdForKey(conversationKey),
            explicitIds: [...turnExplicitMemoryIds],
            readIds: [...turnReadMemoryIds],
            replyText: combinedReply,
          });
        } catch {}
      }
      if (turnVisionLabels.length > 0) {
        try {
          const cap = extractMediaCaption({
            summary: turnReplySummary,
            assistantText: combinedReply,
            labels: turnVisionLabels,
          });
          if (cap) this.memoryService.appendMediaCaption?.({ conversationKey, caption: cap });
        } catch {}
      }
    }

    if (qqReplied && this.inboxStore && Array.isArray(inboxIds) && inboxIds.length) {
      for (const id of inboxIds) {
        try {
          this.inboxStore.update(id, { status: 'done', handledNote: '已通过 QQ 回复' });
        } catch {}
      }
    }

    const inputTotal = totalUsage.cacheHit + totalUsage.cacheMiss;
    const cacheHitRate = inputTotal > 0 ? Number((totalUsage.cacheHit / inputTotal).toFixed(4)) : 0;
    const heaviest = toolTrace.slice().sort((a, b) => (b.resultChars || 0) - (a.resultChars || 0))[0];
    this.turnTraceStore?.record({
      sessionKey,
      category,
      eventType,
      model: usedModel,
      rounds: roundRecords,
      tools: toolTrace.map((t) => ({
        round: t.round,
        tool: t.tool,
        action: t.action,
        resultChars: t.resultChars,
        durationMs: t.durationMs,
        ok: t.ok,
      })),
      totalUsage,
      totalCostCny: Number(totalCostCny.toFixed(6)),
      cacheHitRate,
      heaviestTool: heaviest ? { tool: `${heaviest.tool}.${heaviest.action}`, chars: heaviest.resultChars } : null,
    });

    const PASSIVE_INDEX_CALLS = new Set(['memory:regions', 'memory:catalog']);
    const meaningfulTools = [];
    let okToolCalls = 0;
    let failedToolCalls = 0;
    for (const t of toolTrace) {
      if (t.ok) okToolCalls += 1;
      else failedToolCalls += 1;
      if (!t.ok) continue;
      const effTool = t.tool === 'tool_use' ? String(t.args?.tool || '').trim() : t.tool;
      const effAction = t.tool === 'tool_use'
        ? String(t.args?.action || t.args?.params?.action || '').trim().toLowerCase()
        : String(t.action || '').trim().toLowerCase();
      if (effTool === 'tool_help' || PASSIVE_INDEX_CALLS.has(`${effTool}:${effAction}`)) continue;
      meaningfulTools.push(effAction ? `${effTool}.${effAction}` : effTool);
    }

    if (typeof this.onTurnEnd === 'function') {
      try {
        this.onTurnEnd({
          ok: true,
          sessionKey,
          conversationKey,
          autonomySelf: Boolean(autonomySelf),
          workRunId: String(workRunId || ''),
          toolCalls: toolTrace.length,
          okToolCalls,
          failedToolCalls,
          meaningfulToolCalls: meaningfulTools.length,
          successTools: meaningfulTools,
          replyText: String(finalAssistant?.content || ''),
          costCny: Number(totalCostCny.toFixed(6)),
        });
      } catch (err) {
        this.logger?.warn('brain', 'turn.end_hook.failed', { error: err?.message || String(err) });
      }
    }

    this.logger?.info('brain', 'turn.complete', {
      sessionKey,
      category,
      eventType,
      toolCalls: toolTrace.length,
      llmAttempts,
      costCny: Number(totalCostCny.toFixed(6)),
      usage: totalUsage,
    });

    return {
      ok: true,
      sessionKey,
      replyText: String(finalAssistant?.content || ''),
      toolTrace,
      usage: totalUsage,
      llmAttempts,
      costCny: Number(totalCostCny.toFixed(6)),
      rounds: roundRecords.length,
      cacheHitRate,
      systemBreakdown: breakdown,
    };
  }
}
