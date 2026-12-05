import fs from 'node:fs';
import { createPaths, ensureDataDirs } from './paths.js';
import { readConfig, saveConfigPatch } from './config.js';
import { createLogger } from './logger.js';
import { ensureSafetyBoundary } from './security/safety-policy.js';
import { ensurePersonaCard } from './persona/index.js';
import { MemoryService } from './memory/service.js';
import { SocialV2Store, WaitQueue, StickerLibrary, SlangRegistry } from './social-v2/index.js';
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
import { createMediaTool } from '../tools/media/index.js';
import { createWebTool } from '../tools/web/index.js';
import { createTownTool } from '../tools/town/index.js';
import { createRssTool, RssStore } from '../tools/rss/index.js';
import { readBiliCredentials } from '../tools/bili/api.js';
import { OutboxQueue } from '../triggers/outbox.js';
import { EventBus } from '../triggers/event-bus.js';
import { QqWsTrigger } from '../triggers/qq-ws.js';
import { LiteScheduler } from '../triggers/scheduler.js';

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
  const memoryService = new MemoryService(paths, cfg, logger);
  const socialStore = new SocialV2Store(paths.stateDir);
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

  let qqToolExec = null;
  let biliToolExec = null;
  let eventBus = null;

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
  });

  biliToolExec = createBiliTool({
    paths,
    getConfig,
    qqToolExec,
    memoryService,
    socialStore,
  });

  const registry = new ToolRegistry({
    getConfig,
    handlers: {
      qq: qqToolExec,
      bili: biliToolExec,
      qzone: createQzoneTool({ paths, getConfig, onebot, memoryService }),
      memory: createMemoryTool({ memoryService, getConfig }),
      notepad: createNotepadTool({ paths }),
      media: createMediaTool({ paths }),
      web: createWebTool({ getConfig }),
      town: createTownTool({ paths, getConfig }),
      rss: createRssTool({ paths, getConfig }),
    },
  });

  const agentLoop = new AgentLoop({
    paths,
    getConfig,
    memoryService,
    socialStore,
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
  });

  const askDream = async (promptText) => {
    if (eventBus?.isStopped()) throw new Error('系统已急停');
    const bcheck = usageLedger.checkBudget('other');
    if (!bcheck.allowed) throw new Error(bcheck.reason);
    const resp = await llmClient.chat({
      messages: [
        { role: 'system', content: '你是记忆整理引擎，只按要求的 JSON 或摘要格式精简提炼过去对话，不输出多余解释。' },
        { role: 'user', content: String(promptText || '') },
      ],
      temperature: 0.3,
      maxTokens: Math.max(1024, Number(cfg.model?.maxTokens) || 2048),
    });
    usageLedger.record({
      sessionKey: 'memory:dream',
      category: 'other',
      model: resp.model,
      usage: resp.usage,
    });
    return String(resp.message?.content || '');
  };

  eventBus = new EventBus({ stateDir: paths.stateDir, agentLoop, logger });
  const qqWs = new QqWsTrigger({ getConfig, socialStore, waitQueue, memoryService, eventBus, logger });
  const scheduler = new LiteScheduler({ paths, getConfig, eventBus, outbox, onebot, memoryService, biliTool: biliToolExec, rssStore, askDream, logger });

  return {
    paths,
    getConfig,
    updateConfig,
    reloadConfig,
    logger,
    memoryService,
    socialStore,
    waitQueue,
    stickers,
    slang,
    usageLedger,
    sessionStore,
    turnTraceStore,
    rssStore,
    askDream,
    llmClient,
    onebot,
    outbox,
    registry,
    agentLoop,
    eventBus,
    qqWs,
    scheduler,
    startBackground() {
      backgroundStarted = true;
      qqWs.start();
      scheduler.start();
    },
    stop() {
      backgroundStarted = false;
      qqWs.stop();
      scheduler.stop();
      memoryService.close();
    },
  };
}
