import fs from 'node:fs';
import path from 'node:path';
import { createPaths, ensureDataDirs } from './paths.js';
import { readConfig, saveConfigPatch } from './config.js';
import { createLogger } from './logger.js';
import { ensureSafetyBoundary } from './security/safety-policy.js';
import { ApprovalStore } from './security/approvals.js';
import { ExecutionGovernor } from './security/execution-governor.js';
import { ensurePersonaCard } from './persona/index.js';
import { MemoryService } from './memory/service.js';
import { NotesStore } from './notes/store.js';
import { SocialV2Store, WaitQueue, StickerLibrary, SlangRegistry } from './social-v2/index.js';
import { InboxStore } from './inbox/store.js';
import { SpillStore } from './brain/spill-store.js';
import { UsageLedger } from './brain/usage-ledger.js';
import { SessionStore } from './brain/session-store.js';
import { TurnTraceStore } from './brain/turn-trace.js';
import { LlmClient } from './brain/llm-client.js';
import { AgentLoop } from './brain/agent-loop.js';
import { ToolRegistry } from '../tools/registry.js';
import { OneBotClient } from '../tools/qq/onebot.js';
import { createQqTool } from '../tools/qq/index.js';
import { createBiliTool } from '../tools/bili/index.js';
import { createQzoneTool } from '../tools/qzone/index.js';
import { createMemoryTool } from '../tools/memory/index.js';
import { createNotepadTool } from '../tools/notepad/index.js';
import { createNotesTool } from '../tools/notes/index.js';
import { createMediaTool } from '../tools/media/index.js';
import { createWebTool } from '../tools/web/index.js';
import { createTownTool } from '../tools/town/index.js';
import { createTownBridge } from './town/bridge.js';
import { createTownApi } from './town/api.js';
import { createRssTool, RssStore } from '../tools/rss/index.js';
import { readBiliCredentials } from '../tools/bili/api.js';
import { OutboxQueue } from '../triggers/outbox.js';
import { EventBus } from '../triggers/event-bus.js';
import { QqWsTrigger } from '../triggers/qq-ws.js';
import { LiteScheduler } from '../triggers/scheduler.js';
import { AutonomyEngine } from './autonomy/engine.js';
import { AutonomyStore } from './autonomy/store.js';
import { MindEngine } from './mind/engine.js';
import { ArtifactStore } from './artifacts/store.js';
import { createOfficeTool, OFFICE_TOOL_SPEC } from '../tools/office/index.js';
import { WorkLedger } from './work/ledger.js';
import { WorkRunner } from './work/runner.js';
import { createWorkTool, WORK_TOOL_SPEC } from '../tools/work/index.js';
import { InitiativeStore } from './initiative/store.js';
import { InitiativeCoordinator } from './initiative/coordinator.js';

export function createStellarLiteApp({ dataDir = '' } = {}) {
  const paths = ensureDataDirs(createPaths(dataDir));
  let cfg = readConfig(paths);
  let backgroundStarted = false;
  const getConfig = () => cfg;
  const updateConfig = (patch) => {
    cfg = saveConfigPatch(paths, patch);
    llmClient.cfg = cfg;
    usageLedger.cfg = cfg;
    memoryService.syncConfig(cfg);
    if (patch && patch.characterId) {
      ensurePersonaCard(paths, cfg.characterId || 'deepseek');
    }
    if (patch && (patch.snowluma || patch.qq)) {
      onebot.cachedAt = 0;
      onebot.lastStatusAt = 0;
      if (backgroundStarted) qqWs.restart();
    }
    return cfg;
  };
  const reloadConfig = () => {
    cfg = readConfig(paths);
    llmClient.cfg = cfg;
    usageLedger.cfg = cfg;
    memoryService.syncConfig(cfg);
    return cfg;
  };

  ensureSafetyBoundary(paths);
  ensurePersonaCard(paths, cfg.characterId || 'deepseek');

  const logger = createLogger(paths.logsDir);
  const autonomyStore = new AutonomyStore({ stateDir: paths.stateDir });
  const memoryService = new MemoryService(paths, cfg, logger);
  const notesStore = new NotesStore({ root: path.join(paths.dataDir, 'cetus-notes') });
  const mind = new MindEngine({ paths, getConfig, logger, memoryService, notesStore });
  const socialStore = new SocialV2Store(paths.stateDir);
  const inboxStore = new InboxStore({ inboxDir: paths.inboxDir, logger, retentionDays: cfg.inbox?.retentionDays || 30 });
  const spillStore = new SpillStore({ stateDir: paths.stateDir });
  const approvalsStore = new ApprovalStore({ stateDir: paths.stateDir, getConfig, logger });
  const waitQueue = new WaitQueue();
  const stickers = new StickerLibrary(paths.stateDir);
  const slang = new SlangRegistry(paths.stateDir);
  const usageLedger = new UsageLedger(paths.stateDir, cfg);
  const sessionStore = new SessionStore(paths.sessionsDir);
  const turnTraceStore = new TurnTraceStore(paths.logsDir);
  const rssStore = new RssStore(paths.stateDir);
  const llmClient = new LlmClient(cfg, logger);
  const onebot = new OneBotClient(getConfig);
  const outbox = new OutboxQueue(paths.stateDir, logger);
  const artifacts = new ArtifactStore({ root: paths.artifactsDir, getConfig, logger });
  const workLedger = new WorkLedger({ filePath: path.join(paths.dataDir, 'work', 'work-ledger.db'), logger });
  let workRunner = null;
  const initiativeStore = new InitiativeStore({ filePath: path.join(paths.dataDir, 'initiative', 'initiative.db'), logger });
  let initiativeCoordinator = null;

  let qqToolExec = null;
  let biliToolExec = null;
  let qzoneToolExec = null;
  let eventBus = null;
  const governor = new ExecutionGovernor({ stateDir: paths.stateDir, getConfig, logger });

  const notifyOwner = async (text) => {
    const c = getConfig();
    if (!c.ownerQQ || !c.snowluma?.enabled) return { sent: false };
    try {
      await onebot.sendPrivateMsg(c.ownerQQ, String(text || '').slice(0, 800));
      return { sent: true };
    } catch (err) {
      logger?.warn('app', 'notify_owner.failed', { error: err?.message ?? String(err) });
      return { sent: false, error: err?.message ?? String(err) };
    }
  };

  qqToolExec = createQqTool({
    paths,
    getConfig,
    socialStore,
    waitQueue,
    stickers,
    slang,
    memoryService,
    onebot,
    outboxPush: (entry) => outbox.push(entry),
    spillStore,
    inboxStore,
    getEventBus: () => eventBus,
    autonomyStore,
    governor,
    artifacts,
  });

  biliToolExec = createBiliTool({
    paths,
    getConfig,
    qqToolExec,
    memoryService,
    socialStore,
    approvalsStore,
    inboxStore,
    notifyOwner,
  });

  qzoneToolExec = createQzoneTool({
    paths,
    getConfig,
    onebot,
    memoryService,
    approvalsStore,
    inboxStore,
    notifyOwner,
  });

  const townApi = createTownApi({ getConfig, paths, logger });

  const officeToolExec = createOfficeTool({ paths, getConfig, artifacts });
  const registry = new ToolRegistry({
    getConfig,
    governor,
    handlers: {
      qq: qqToolExec,
      bili: biliToolExec,
      qzone: qzoneToolExec,
      memory: createMemoryTool({ memoryService, getConfig, inboxStore }),
      notepad: createNotepadTool({ paths }),
      notes: createNotesTool({ paths }),
      media: createMediaTool({ paths, getConfig, spillStore }),
      web: createWebTool({ getConfig }),
      town: createTownTool({ paths, getConfig, townApi, getBridge: () => townBridge }),
      rss: createRssTool({ paths, getConfig }),
      office: officeToolExec,
    },
  });

  registry.registerTool(OFFICE_TOOL_SPEC, officeToolExec);

  const agentLoop = new AgentLoop({
    paths,
    getConfig,
    memoryService,
    socialStore,
    inboxStore,
    spillStore,
    sessionStore,
    usageLedger,
    turnTraceStore,
    registry,
    llmClient,
    logger,
    getBiliSelf: () => readBiliCredentials(paths),
    getQqSelf: () => {
      const uin = qqWs?.selfId || onebot.cached?.uin || cfg.snowluma?.targetUin || '';
      const nick = onebot.cached?.nickname || cfg.selfName || '';
      return uin ? { uin, nickname: nick } : null;
    },
    isStopped: () => eventBus?.isStopped() || false,
    outboxPush: (entry) => outbox.push(entry),
    mind,
  });

  const townBridge = createTownBridge({ getConfig, paths, agentLoop, inboxStore, logger });

  workRunner = new WorkRunner({ ledger: workLedger, artifacts, governor, usageLedger, getAgentLoop: () => agentLoop, getConfig, logger });
  const workToolExec = createWorkTool({ ledger: workLedger, runner: workRunner, getConfig });
  registry.registerTool(WORK_TOOL_SPEC, workToolExec);

  const askDream = async (promptOrOpts) => {
    if (eventBus?.isStopped()) throw new Error('系统已急停');
    const bcheck = usageLedger.checkBudget('other');
    if (!bcheck.allowed) throw new Error(bcheck.reason);
    const isObj = promptOrOpts && typeof promptOrOpts === 'object';
    const defaultSystem = '你是记忆整理引擎，只按要求的 JSON 或摘要格式精简提炼过去对话，不输出多余解释。';
    const systemText = isObj && promptOrOpts.system ? String(promptOrOpts.system) : defaultSystem;
    const userText = isObj ? String(promptOrOpts.user || '') : String(promptOrOpts || '');
    const reqMaxTokens = isObj && Number(promptOrOpts.maxTokens) > 0
      ? Number(promptOrOpts.maxTokens)
      : Math.max(1024, Number(cfg.model?.maxTokens) || 2048);
    const reqEffort = isObj && promptOrOpts.reasoningEffort !== undefined
      ? promptOrOpts.reasoningEffort
      : undefined;
    const resp = await llmClient.chat({
      messages: [
        { role: 'system', content: systemText },
        { role: 'user', content: userText },
      ],
      temperature: 0.3,
      maxTokens: reqMaxTokens,
      reasoningEffort: reqEffort,
    });
    usageLedger.record({
      sessionKey: 'memory:dream',
      category: 'other',
      model: resp.model,
      usage: resp.usage,
    });
    return String(resp.message?.content || '');
  };
  mind.askDream = askDream;

  eventBus = new EventBus({ stateDir: paths.stateDir, agentLoop, logger });
  governor.setStopCheck(() => eventBus.isStopped());
  initiativeCoordinator = new InitiativeCoordinator({
    store: initiativeStore,
    workLedger,
    workRunner,
    llmClient,
    usageLedger,
    governor,
    onebot,
    socialStore,
    getConfig,
    logger,
  });

  const autonomy = new AutonomyEngine({
    paths,
    getConfig,
    logger,
    memoryService,
    notesStore,
    socialStore,
    eventBus,
    llmClient,
    usageLedger,
    mind,
    store: autonomyStore,
  });

  // 自主时间与真实对话都通过这个钩子回到引擎：空白回合按“有没有有效产出”退避，真实回合立刻清零。
  agentLoop.onTurnEnd = (info = {}) => {
    try {
      if (info.workRunId) return; // 到期工作运行由 WorkRunner 按证据结算，不计作自由自主回合。
      if (info.autonomySelf) {
        if (info.ok === false) {
          autonomy.noteFreeOutcome({ acted: false });
          return;
        }
        const acted = typeof info.meaningfulToolCalls === 'number'
          ? info.meaningfulToolCalls > 0
          : Number(info.toolCalls) > 0;
        autonomy.noteFreeOutcome({ acted });
        if (acted && typeof mind?.noteFreeTurn === 'function') {
          try {
            mind.noteFreeTurn({
              toolCalls: info.toolCalls,
              successTools: info.successTools || [],
              replyText: info.replyText || '',
            });
          } catch {}
        }
      } else {
        autonomy.resetIdle({ reason: String(info.sessionKey || 'turn') });
      }
    } catch (err) {
      logger.warn('autonomy', 'turn.hook.failed', { error: err?.message || String(err) });
    }
  };

  const executeApprovedAction = async (id, { decision = 'approve', by = 'owner', reason = '' } = {}) => {
    const dec = approvalsStore.decide(id, { decision, by, reason });
    if (!dec.ok) return dec;
    if (dec.item.status === 'rejected') {
      return { ok: true, item: dec.item, executed: false };
    }
    const ver = approvalsStore.verifyForExecution(id);
    if (!ver.ok) return ver;
    const rec = ver.item;
    try {
      const result = await registry.execute(rec.tool, { ...rec.args, action: rec.action, go: true }, {
        sessionKey: 'owner:approval',
        conversationKey: rec.fromKey || `private:${getConfig().ownerQQ || ''}`,
        isOwner: true,
        trusted: true,
        peerId: getConfig().ownerQQ || '',
      });
      const updated = approvalsStore.markExecuted(id, {
        ok: true,
        resultSummary: JSON.stringify(result).slice(0, 260),
      });
      return { ok: true, executed: true, item: updated || dec.item, result };
    } catch (err) {
      const msg = err?.message ?? String(err);
      const updated = approvalsStore.markExecuted(id, { ok: false, error: msg });
      return { ok: false, executed: false, error: msg, item: updated || dec.item };
    }
  };

  const answerAskOwner = async (questionId, answer) => {
    return await registry.execute('qq', { action: 'ask_owner', actionMode: 'answer', questionId, answer }, {
      sessionKey: 'owner:private',
      conversationKey: getConfig().ownerQQ ? `private:${getConfig().ownerQQ}` : '',
      isOwner: true,
      trusted: true,
    });
  };

  const onOwnerCommand = async (plainText) => {
    const text = String(plainText || '').trim();
    const aprM = /^(同意|批准|拒绝|驳回)\s+(apr_[a-z0-9_]+)(?:\s+([\s\S]+))?$/i.exec(text);
    if (aprM) {
      const decision = /拒绝|驳回/.test(aprM[1]) ? 'reject' : 'approve';
      const out = await executeApprovedAction(aprM[2], { decision, by: 'qq_owner', reason: aprM[3] || '' });
      const msg = out.ok
        ? (decision === 'reject' ? `已拒绝审批单 ${aprM[2]}` : `已批准并执行审批单 ${aprM[2]}：${out.item?.label || ''}`)
        : `处理审批单 ${aprM[2]} 失败：${out.error || '未知错误'}`;
      await notifyOwner(msg);
      return { handled: true, type: 'approval_command', out };
    }
    const qM = /^回复\s+(q-[a-z0-9]+)\s+([\s\S]+)$/i.exec(text);
    if (qM) {
      try {
        const out = await answerAskOwner(qM[1], qM[2]);
        await notifyOwner(`已记录对请示 ${qM[1]} 的答复${out.queuedBack ? '，并已通知 Cetus 转达原会话' : ''}。`);
        return { handled: true, type: 'ask_owner_reply', out };
      } catch (err) {
        await notifyOwner(`回复请示 ${qM[1]} 失败：${err?.message ?? String(err)}`);
        return { handled: true, type: 'ask_owner_reply', ok: false, error: err?.message ?? String(err) };
      }
    }
    return { handled: false };
  };

  const qqWs = new QqWsTrigger({ getConfig, socialStore, waitQueue, memoryService, inboxStore, eventBus, logger, onOwnerCommand, mind, onebot });
  const scheduler = new LiteScheduler({ paths, getConfig, eventBus, outbox, onebot, memoryService, inboxStore, biliTool: biliToolExec, rssStore, askDream, mind, logger, governor });

  return {
    paths,
    getConfig,
    updateConfig,
    reloadConfig,
    logger,
    memoryService,
    socialStore,
    inboxStore,
    spillStore,
    approvalsStore,
    executeApprovedAction,
    answerAskOwner,
    waitQueue,
    stickers,
    slang,
    usageLedger,
    governor,
    artifacts,
    workLedger,
    get workRunner() { return workRunner; },
    initiativeStore,
    get initiativeCoordinator() { return initiativeCoordinator; },
    sessionStore,
    turnTraceStore,
    rssStore,
    askDream,
    llmClient,
    onebot,
    outbox,
    registry,
    agentLoop,
    townBridge,
    townApi,
    eventBus,
    autonomy,
    mind,
    qqWs,
    scheduler,
    startBackground() {
      backgroundStarted = true;
      qqWs.start();
      scheduler.start();
      mind.start();
      // 单一总闸启用时，旧自由自主与独立工作 timer 不得并跑；配置冲突时两边都不跑。
      if (getConfig()?.coordinator?.enabled === true) {
        if (getConfig()?.autonomy?.enabled !== true) initiativeCoordinator.start();
      } else {
        autonomy.start();
        workRunner.start();
      }
      townBridge.start().catch((err) => logger.warn('town', 'town.bridge.start_failed', { error: err?.message || String(err) }));
      // DEP-1 启动自检：若可选依赖未落盘则记清晰提示日志，避免运行时无声降级
      const checkOptional = async () => {
        const missing = [];
        for (const [name, spec] of [
          ['@resvg/resvg-js', '@resvg/resvg-js'],
          ['pdfjs-dist', 'pdfjs-dist/legacy/build/pdf.mjs'],
          ['js-yaml', 'js-yaml'],
          ['exceljs', 'exceljs'],
          ['docx', 'docx'],
          ['pptxgenjs', 'pptxgenjs'],
        ]) {
          try { await import(spec); } catch { missing.push(name); }
        }
        if (missing.length) {
          logger?.warn('system', 'deps.optional_missing', {
            missing,
            hint: '可在项目根目录运行 npm install 安装可选依赖（PDF 解析与绘图渲染依赖它们）',
          });
        }
      };
      checkOptional().catch(() => {});
    },
    stop() {
      backgroundStarted = false;
      qqWs.stop();
      scheduler.stop();
      autonomy.stop();
      workRunner?.stop();
      initiativeCoordinator?.stop();
      mind.stop();
      townBridge.stop().catch(() => {});
      try { socialStore.flush(); } catch {}
      memoryService.close();
      try { workLedger.close(); } catch {}
      try { initiativeStore.close(); } catch {}
    },
  };
}
