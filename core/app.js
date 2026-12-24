import { LifeService } from './life/service.js';
import { LifeActionLoop } from './autonomy/life-action-loop.js';
import { createLifeActionAdapters } from './autonomy/life-action-adapters.js';
import { createDeepseekBalanceService, registerDeepseekBalanceTool } from './balance/deepseek.js';
import { createOwnerInquiryService, registerOwnerInquiryTool } from './autonomy/owner-inquiry.js';
import { registerLifeTool } from '../tools/life/index.js';
import { createTextHelper } from './brain/text-helper.js';
import { createSubbrainManager } from './brain/subbrains/index.js';
import { HeavyTaskQueue, defaultHeavyLockPath } from './media/resource-coordinator.js';
import { createMediaNotice } from '../triggers/owner-latency.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createPaths, ensureDataDirs } from './paths.js';
import { readConfig, saveConfigPatch, atomicWriteJson, deepMerge } from './config.js';
import { BackgroundBudget, validateBudgetConfig } from './background/budget.js';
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
import { createDouyinSourceProvider } from '../tools/media/douyin/provider.js';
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
import { AutonomyJournal } from './autonomy/journal.js';
import { MindEngine } from './mind/engine.js';
import { ArtifactStore } from './artifacts/store.js';
import { VisualArtifactStore } from '../tools/media/diagram/artifacts.js';
import { createOfficeTool, OFFICE_TOOL_SPEC } from '../tools/office/index.js';
import { WorkLedger } from './work/ledger.js';
import { WorkRunner } from './work/runner.js';
import {createBookProcessor} from './work/finance/book.js';
import { DelegationService, isDelegationEnabled, purgeExpiredDelegationMaterials } from './work/delegation.js';
import { createWorkTool, WORK_TOOL_SPEC } from '../tools/work/index.js';
import { InitiativeStore } from './initiative/store.js';
import { InitiativeCoordinator } from './initiative/coordinator.js';
import { runHousekeeping as runHousekeepingCore } from './maintenance.js';
import { TiebaService } from './tieba/service.js';
import { createTiebaTool, TIEBA_TOOL_SPEC } from '../tools/tieba/index.js';
import { ReminderService } from './reminders/service.js';
import { ReminderRunner } from './reminders/runner.js';
import { createReminderTool, REMINDER_TOOL_SPEC } from '../tools/reminders/index.js';
import { VoiceService } from './voice/service.js';
import { VoiceRunner } from './voice/runner.js';
import { createVoiceTool, VOICE_TOOL_SPEC } from '../tools/voice/index.js';
import { AudioWorkbenchService } from './audio-workbench/service.js';
import { createAudioWorkbenchTool, AUDIO_WORKBENCH_TOOL_SPEC, shouldExposeAudioWorkbenchTool } from '../tools/audio-workbench/index.js';

export function createStellarLiteApp(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const { douyinProvider = null, subbrainAdapters = null } = opts;
  const paths = ensureDataDirs(Object.hasOwn(opts, 'dataDir') ? createPaths(opts.dataDir) : createPaths());
  let cfg = readConfig(paths);
  let backgroundStarted = false;
  let backgroundAuxStarted = false;
  let backgroundBudget = null;
  let runtimeGeneration = 0;
  let runtimeState = { desired: 'uninitialized', effective: 'not_started', pending: false, lastError: '', nextEligibleAt: null };
  let reconcileRuntime = null;
  const getConfig = () => cfg;
  const applyConfigSideEffects = (prev, patch) => {
    llmClient.cfg = cfg;
    usageLedger.cfg = cfg;
    backgroundBudget.getConfig = getConfig;
    memoryService.syncConfig(cfg);
    if (patch && patch.characterId) ensurePersonaCard(paths, cfg.characterId || 'deepseek');
    if (patch && (patch.snowluma || patch.qq)) {
      onebot.cachedAt = 0;
      onebot.lastStatusAt = 0;
      if (backgroundStarted) qqWs.restart();
    }
  };
  const updateConfig = (patch) => {
    const before = cfg;
    const candidate = deepMerge(cfg, patch || {});
    const verdict = validateBudgetConfig(candidate);
    if (!verdict.ok) {
      runtimeState = { ...runtimeState, lastError: verdict.errors.map((e) => e.field + (e.reason ? ':' + e.reason : '')).join(','), errors: verdict.errors };
      throw Object.assign(new Error('配置校验失败: ' + runtimeState.lastError), { code: verdict.errors.some((e) => e.reason === 'dual_main_loop') ? 'dual_main_loop' : 'invalid_budget_config', errors: verdict.errors });
    }
    try {
      cfg = saveConfigPatch(paths, patch || {});
      applyConfigSideEffects(before, patch || {});
      const st = reconcileRuntime ? reconcileRuntime({ reason: 'updateConfig' }) : null;
      if (st && st.ok === false) throw Object.assign(new Error(st.lastError || 'runtime_reconcile_failed'), { code: st.lastError || 'runtime_reconcile_failed' });
      return cfg;
    } catch (err) {
      // 回滚旧配置，并把旧的有效运行态恢复回来；恢复不了就显式停用，不假装成功。
      try {
        cfg = before;
        atomicWriteJson(paths.configFile, cfg, { backupsDir: paths.editBackupsDir });
        llmClient.cfg = cfg; usageLedger.cfg = cfg; memoryService.syncConfig(cfg);
        if (reconcileRuntime) reconcileRuntime({ reason: 'rollback', previousError: err?.code || 'reconcile_failed' });
      } catch (rollbackErr) {
        runtimeState = { ...runtimeState, effective: 'disabled', pending: false, lastError: 'rollback_failed:' + (rollbackErr?.code || rollbackErr?.message || 'error') };
      }
      throw err;
    }
  };
  const reloadConfig = () => {
    const next = readConfig(paths);
    const verdict = validateBudgetConfig(next);
    if (!verdict.ok) {
      runtimeState = { ...runtimeState, lastError: verdict.errors.map((e) => e.field + (e.reason ? ':' + e.reason : '')).join(','), errors: verdict.errors };
      throw Object.assign(new Error('配置校验失败: ' + runtimeState.lastError), { code: 'invalid_budget_config', errors: verdict.errors });
    }
    const before = cfg; cfg = next;
    try {
      applyConfigSideEffects(before, next);
      const st = reconcileRuntime ? reconcileRuntime({ reason: 'reloadConfig' }) : null;
      if (st && st.ok === false) throw Object.assign(new Error(st.lastError || 'runtime_reconcile_failed'), { code: st.lastError || 'runtime_reconcile_failed' });
      return cfg;
    } catch (err) {
      try { cfg = before; atomicWriteJson(paths.configFile, cfg, { backupsDir: paths.editBackupsDir }); llmClient.cfg = cfg; usageLedger.cfg = cfg; memoryService.syncConfig(cfg); if (reconcileRuntime) reconcileRuntime({ reason: 'rollback_reload', previousError: err?.code || 'reconcile_failed' }); } catch { runtimeState = { ...runtimeState, effective: 'disabled', lastError: 'rollback_failed' }; }
      throw err;
    }
  };

  ensureSafetyBoundary(paths);
  ensurePersonaCard(paths, cfg.characterId || 'deepseek');

  const logger = createLogger(paths.logsDir);
  const tiebaService = new TiebaService({ paths, getConfig, logger });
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
  const visualArtifacts = new VisualArtifactStore({ root: path.join(paths.mediaDir, 'visuals'), getConfig, logger });
  const workLedger = new WorkLedger({ filePath: path.join(paths.dataDir, 'work', 'work-ledger.db'), logger });
  const delegationService = isDelegationEnabled(cfg)
    ? new DelegationService({
      processor: cfg.work.delegation.bookMode === true ? createBookProcessor() : null,
      workLedger,
      dataDir: paths.dataDir,
      getConfig,
      onebot,
      isStopped: () => eventBus?.isStopped?.() === true,
      logger,
    })
    : null;
  let workRunner = null;
  const initiativeStore = new InitiativeStore({ filePath: path.join(paths.dataDir, 'initiative', 'initiative.db'), logger });
  let initiativeCoordinator = null;

  let qqToolExec = null;
  let biliToolExec = null;
  let qzoneToolExec = null;
  let eventBus = null;
  backgroundBudget = new BackgroundBudget({
    stateDir: paths.stateDir, getConfig, now: () => Date.now(),
    isForegroundBusy: () => { try { const st = eventBus?.status?.(); return (st?.activeSessions || []).some((k) => k !== 'autonomy:free' && !String(k).startsWith('work:') && !String(k).startsWith('autonomy:work')); } catch { return false; } },
    isStopped: () => { try { return eventBus?.isStopped?.() === true; } catch { return false; } },
    leaseTtlMs: Math.max(120_000, Number(cfg?.coordinator?.leaseTtlMs) || 30 * 60_000), logger,
  });
  backgroundBudget.moneyAllowed = async () => {
    try {
      if (!usageLedger || typeof usageLedger.checkBudget !== 'function') return { allowed: false, reason: 'budget_check_failed' };
      const verdict = usageLedger.checkBudget('other', '', { ownerChat: false });
      return verdict && verdict.allowed === true ? { allowed: true } : { allowed: false, reason: verdict?.reason || 'budget_wait' };
    } catch { return { allowed: false, reason: 'budget_check_failed' }; }
  };
  const governor = new ExecutionGovernor({ stateDir: paths.stateDir, getConfig, logger });
  if (delegationService) {
    delegationService.governor = governor;
    delegationService.checkBudget = ({ at, roleId }) => {
      try {
        const st = backgroundBudget?.status?.({ roleId, now: at });
        if (st?.paused) return { allowed: false, reason: 'budget_paused' };
        const v = usageLedger?.checkBudget?.('other', '', { ownerChat: false, now: at });
        if (v && v.allowed === false) return { allowed: false, reason: v.reason || 'budget_wait' };
        return { allowed: true };
      } catch {
        return { allowed: false, reason: 'budget_check_failed' };
      }
    };
  }
  const reminderService = new ReminderService({ paths, getConfig, logger, now: () => Date.now(), onebot, getEventBus: () => eventBus });
  const reminderRunner = new ReminderRunner({ service: reminderService, getConfig, logger });
  const voiceService = new VoiceService({ paths, getConfig, logger, onebot, getEventBus: () => eventBus, now: () => Date.now() });
  const voiceRunner = new VoiceRunner({ service: voiceService, getConfig, logger });
  const audioWorkbench = new AudioWorkbenchService({ paths, getConfig, logger, now: () => Date.now() });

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
    reminderService,
    autonomyStore,
    governor,
    artifacts,
    visualArtifacts,
    delegationService,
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
  const tiebaToolExec = createTiebaTool({ service: tiebaService });
  const reminderToolExec = createReminderTool({ service: reminderService });
  const voiceToolExec = createVoiceTool({ service: voiceService });
  const audioWorkbenchToolExec = createAudioWorkbenchTool({ service: audioWorkbench, paths });
  const registry = new ToolRegistry({
    getConfig,
    governor,
    handlers: {
      qq: qqToolExec,
      bili: biliToolExec,
      qzone: qzoneToolExec,
      memory: createMemoryTool({ memoryService, getConfig, inboxStore }),
      notepad: createNotepadTool({ paths }),
      notes: createNotesTool({ paths, getConfig }),
      media: createMediaTool({ paths, getConfig, spillStore, visualArtifacts, visualLogger: logger, douyinProvider }),
      web: createWebTool({ getConfig, paths }),
      town: createTownTool({ paths, getConfig, townApi, getBridge: () => townBridge, onebot, governor }),
      rss: createRssTool({ paths, getConfig }),
      office: officeToolExec,
      tieba: tiebaToolExec,
      reminder: reminderToolExec,
      voice: voiceToolExec,
    },
  });

  registry.registerTool(OFFICE_TOOL_SPEC, officeToolExec);
  registry.registerTool(TIEBA_TOOL_SPEC, tiebaToolExec);
  registry.registerTool(REMINDER_TOOL_SPEC, reminderToolExec);
  registry.registerTool(VOICE_TOOL_SPEC, voiceToolExec);
  // Expose the workbench tool to both Stellar Lite roles; each app has its own AudioWorkbenchService/paths.
  if (shouldExposeAudioWorkbenchTool(getConfig())) registry.registerTool(AUDIO_WORKBENCH_TOOL_SPEC, audioWorkbenchToolExec);

  const life = new LifeService({paths,getConfig,logger,onebot,governor,getEventBus:()=>eventBus,workLedger,reminderService,usageLedger,notesStore});
  if (typeof mind.setLife === 'function') mind.setLife(life);
  registerLifeTool(registry,life);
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
      const curCfg = getConfig();
      const uin = curCfg.snowluma?.targetUin || qqWs?.selfId || onebot.cached?.uin || '';
      const nick = curCfg.selfName || onebot.cached?.nickname || '';
      return uin ? { uin, nickname: nick } : null;
    },
    isStopped: () => eventBus?.isStopped() || false,
    outboxPush: (entry) => outbox.push(entry),
    mind,
    budget: backgroundBudget,
  });

  agentLoop.life = life;
  const townBridge = createTownBridge({ getConfig, paths, agentLoop, inboxStore, logger });

  workRunner = new WorkRunner({ ledger: workLedger, artifacts, governor, usageLedger, budget: backgroundBudget, getAgentLoop: () => agentLoop, getConfig, logger });
  const workToolExec = createWorkTool({ ledger: workLedger, runner: workRunner, delegationService, getConfig });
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
      : (getConfig()?.memory?.dreamReasoningEffort ?? 'none');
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

  eventBus = new EventBus({
    stateDir: paths.stateDir, agentLoop, logger,
    createNotice: task => createMediaNotice(task, {
      getConfig, logger, isStopped: () => eventBus.isStopped(),
      send: (id, text) => governor.runSend(task, { kind: 'message', target: task.conversationKey },
        () => onebot.sendPrivateMsg(id, text)),
    }),
  });
  governor.setStopCheck(() => eventBus.isStopped());
  const autonomyJournal = new AutonomyJournal({ stateDir: paths.stateDir, role: String(getConfig()?.characterId || '') });
  life.setSignalsProvider?.((project) => {
    try {
      const role=String(getConfig()?.characterId || ''); const rows=autonomyJournal.list({limit:200}).filter(e=>e.projectId===project.id && (!e.role || e.role===role || e.role==='unknown'));
      return { recentCostCny: rows.reduce((sum,e)=>sum+(Number(e.costCny)||0),0), recentModelCalls: rows.reduce((sum,e)=>sum+(Number(e.modelCalls)||0),0) };
    } catch { return {recentCostCny:0,recentModelCalls:0}; }
  });
  // 种子的来源类型/能力由宿主配置，工具可用性从真实注册表计算；Cetus/Vela 共用同一套能力定义，数据仍按角色隔离。
  life.setSeedCapabilitiesProvider?.((now) => {
    const c=getConfig()?.life||{}; const names=new Set(registry.allToolNames().filter(name=>registry.isToolEnabled(name)));
    const budget = backgroundBudget.status({roleId:life.roleId(), now});
    const actual=[]; if(names.has('notes')) actual.push('notes','artifact_save'); if(names.has('web')) actual.push('web_search','web_fetch'); if(names.has('life')) actual.push('life');
    return {allowedSourceTypes:Array.isArray(c.seedAllowedSourceTypes)?c.seedAllowedSourceTypes:[],capabilities:Array.isArray(c.seedCapabilities)?c.seedCapabilities:[],tools:Array.isArray(c.seedTools)&&c.seedTools.length?actual.filter(name=>c.seedTools.includes(name)):actual,
      tried:budget.counts?.noProjectSources||[], paused:!budget.ok||budget.paused,
      remaining:Math.max(0,budget.limits.maxNoProject-(budget.counts?.noProjectTries||0))};
  });
  initiativeCoordinator = new InitiativeCoordinator({
    store: initiativeStore,
    workLedger,
    workRunner,
    llmClient,
    usageLedger,
    budget: backgroundBudget,
    governor,
    onebot,
    socialStore,
    autonomyStore,
    getConfig,
    getRole: () => String(getConfig()?.characterId || ''),
    journal: autonomyJournal,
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
    budget: backgroundBudget,
    mind,
    life,
    journal: autonomyJournal,
    initiativeStore,
    leaseTtlMs: Math.max(120_000, Number(getConfig()?.coordinator?.leaseTtlMs) || 30 * 60_000),
    store: autonomyStore,
  });
  const deepseekBalance = createDeepseekBalanceService({getConfig,sharedDir:opts.deepseekBalanceSharedDir,readSnapshot:opts.deepseekBalanceReadSnapshot});
  registerDeepseekBalanceTool(registry,deepseekBalance);
  const ownerInquiry=createOwnerInquiryService({stateDir:paths.stateDir,getConfig,getRole:()=>life.roleId(),governor,onebot});
  registerOwnerInquiryTool(registry,ownerInquiry);

  const lifeActionAdapters=createLifeActionAdapters({getConfig,getRole:()=>life.roleId(),registry,workLedger,reminderService,life,socialStore,inboxStore,governor,onebot,llmClient,usageLedger});
  // Respect the existing inbox audience boundary: no third-party content goes to public
  // sources or a new prompt. Only actual visible, marked-for-owner review signals may
  // create a bounded owner follow-up; the ordinary cross-user memory remains intact.
  const existingGoals=lifeActionAdapters.goals;
  lifeActionAdapters.goals=async(args)=>{
    const goals=await existingGoals(args);
    try{
      if(getConfig()?.autonomy?.social?.shareCards===true && life.shareCards){
        const wanted=new Set((life.data?.motivationTuning?.feedback||[]).filter(f=>f.kind==='more'&&f.roleId===life.roleId()).map(f=>f.projectId));
        for(const card of life.shareCards.listUnused({now:args.now,limit:3})){
          const p=(life.data?.interests||[]).find(x=>x.id===card.projectId&&(!x.roleId||x.roleId===life.roleId()));
          if(!p||!wanted.has(p.id)||!(p.updates||[]).some(u=>u?.verified===true))continue;
          const title=String(p.title||'').replace(/[\r\n\u0000-\u001f]/g,' ').slice(0,70);
          if(!title||/https?:\/\/|\d{5,}|\[CQ:|密码|账号|身份|私密/i.test(title))continue;
          goals.push({key:'research:'+card.id,kind:'goal',title,detail:'已核验的主人偏好方向成果',at:Number(card.at),expiresAt:Number(card.at)+72*3600000,contactText:'你之前表示希望多推进的「'+title+'」有了经核验的新成果。方便时可以在自主生活里看对应记录。',sourceRef:'research:'+card.id});
        }
      }
    }catch{}
    if(getConfig()?.inbox?.enabled===false)return goals;
    try{
      const items=inboxStore.list({audience:'owner',status:'needs_review',sinceMs:args.now-24*3600_000,limit:30})
        .filter(r=>['notify_now','notify_later'].includes(r.notifyOwner));
      if(items.length){
        const stamp=Math.max(...items.map(r=>Number(r.ts)||0)),key=crypto.createHash('sha256').update(JSON.stringify(items.map(r=>String(r.id||r.dedupKey||'')).sort())).digest('hex').slice(0,24);
        if(stamp>0)goals.push({key:'inbox:'+key,kind:'goal',title:'收件箱待审核',detail:'有需要主人查看的通知',at:stamp,expiresAt:stamp+24*3600_000,contactText:'收件箱有 '+items.length+' 条已标记需你处理的新记录。方便时可以在控制台看一下。',sourceRef:'inbox:'+key});
      }
    }catch{}
    return goals;
  };
  // Existing DSH read-only service owns a cross-role threshold episode and its exact
  // fresh-value claim. This candidate contains no balance or credential for the model.
  const getLowBalanceAlerts=({role,ownerId,now})=>{
    const observed=deepseekBalance.observe({ownerId});
    if(observed?.status!=='fresh'||observed.low!==true||observed.alertEligible!==true)return [];
    let claimId='';
    const immutable={ownerId,role};
    const finish=(outcome)=>claimId?deepseekBalance.finishAlert({...immutable,claimId,outcome}):false;
    return [{key:'balance:dsh:'+String(observed.observedAt),kind:'alert',title:'DeepSeek 余额提醒',detail:'最新观测低于提醒阈值',sourceRef:'balance:dsh-deepseek',at:Number(observed.observedAt)||now,expiresAt:now+15*60000,contactText:'DeepSeek 总余额低于 5 元（DSH 最近观测）。你可以在控制台查看金额和更新时间。',
      claim:()=>{const c=deepseekBalance.reserveAlert(immutable);if(!c)return {ok:false};claimId=c.claimId;return {ok:true,text:c.text};},confirm:()=>finish('confirmed'),unknown:()=>finish('unknown'),release:()=>finish('failed')}];
  };
  const lifeActionLoop=new LifeActionLoop({
    stateDir:paths.stateDir,attentionDir:opts.lifeActionAttentionDir||path.join(path.dirname(paths.dataDir),'life-action-attention'),getConfig,getRole:()=>life.roleId(),
    budget:backgroundBudget,isStopped:()=>eventBus?.isStopped?.()===true,
    isBusy:()=>{const st=eventBus?.status?.()||{};return Boolean(st.activeSessions?.length||Number(st.pendingCount)>0);},
    adapters:lifeActionAdapters,getAlerts:async(args)=>{let inquiry=[],balance=[];try{inquiry=await ownerInquiry.listAlerts(args);}catch{};try{balance=getLowBalanceAlerts(args);}catch{};return [...inquiry,...balance];},onFeedback:e=>life.noteActionFeedback(e),logger
  });
  life.setSocialNeedProvider?.((now) => lifeActionLoop.enabled()?(lifeActionLoop.socialSummary(now).need||autonomy.socialNeedSnapshot(now)):autonomy.socialNeedSnapshot(now));
  mind.setSocialNeedProvider?.((now) => autonomy.socialNeedSnapshot(now));
  initiativeCoordinator.setIdleExplorer(async(args)=>{
    const result=await lifeActionLoop.tick(args);
    if(result?.handled===true)return result;
    return autonomy.exploreWhenIdle(args);
  });

  // 自主时间与真实对话都通过这个钩子回到引擎：空白回合按“有没有有效产出”退避，真实回合立刻清零。
  agentLoop.onTurnEnd = (info = {}) => {
    let lifeResult = null;
    let lifeInfo = info;
    try {
      if (info.ownerChat) life.notePositiveInteraction(info);
      if (info.workRunId) { lifeResult = life.noteTurn(info) || null; }
      else if (info.autonomySelf || info.eventType === 'autonomy:free' || String(info.sessionKey || '') === 'autonomy:free') {
        const tid = String(info.autonomyTurnId || ''); let projectId = /^[a-zA-Z0-9_.:-]{1,80}$/.test(String(info.autonomyProjectId || info.projectId || '')) ? String(info.autonomyProjectId || info.projectId) : '';
        if (!projectId && tid) { try { const dispatched = autonomyJournal.get(tid); const role=String(getConfig()?.characterId || ''); if (dispatched?.projectId && (!dispatched.role || dispatched.role===role || dispatched.role==='unknown')) projectId=String(dispatched.projectId); } catch {} }
        lifeInfo = { ...info, projectId }; lifeResult = life.noteTurn(lifeInfo) || null;
      }
    } catch (e) { logger.warn('life','note.failed',{code:e.code||'write_failed'}); }
    try {
      if (info.workRunId) return; // 到期工作运行由 WorkRunner 按证据结算，不计作自由自主回合。
      if (info.autonomySelf) {
        const turnId = String(info.autonomyTurnId || '');
        const isAutonomyFree = info.eventType === 'autonomy:free' || String(info.sessionKey || '') === 'autonomy:free';
        if (!turnId && !isAutonomyFree) return; // 无关后台/联系任务不得回写自由活动退避。
        const lifeProgress = Boolean(lifeResult?.progress === true);
        const outcomeInfo = { reason: info.ok === false ? String(info.code || info.error || 'turn_failed') : '', modelCalls: Number(info.modelCalls) || 0, costCny: Number(info.costCny) || 0, durationMs: Number(info.durationMs) || 0, evidenceRefs: lifeResult?.evidenceRefs || [], decision: lifeResult?.decision === true, runtimeGeneration: Number(info.runtimeGeneration) || 0 };
        if (info.ok === false) {
          // 后段失败不能抹掉失败前已经真实落库并核验的进展；未知/失败本身仍按失败结算预算。
          autonomy.noteFreeOutcome({ acted: false, turnId, outcome: info.noteOutcome === 'unknown' ? 'unknown' : 'failed', outcomeInfo, lifeProgress });
          return;
        }
        const acted = typeof info.meaningfulToolCalls === 'number'
          ? info.meaningfulToolCalls > 0
          : Number(info.toolCalls) > 0;
        autonomy.noteFreeOutcome({ acted, turnId, outcomeInfo, lifeProgress });
        if ((acted || lifeProgress) && typeof mind?.noteFreeTurn === 'function') {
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
        const selfName = String(getConfig()?.selfName || 'AI').trim() || 'AI';
        await notifyOwner(`已记录对请示 ${qM[1]} 的答复${out.queuedBack ? `，并已通知 ${selfName} 转达原会话` : ''}。`);
        return { handled: true, type: 'ask_owner_reply', out };
      } catch (err) {
        await notifyOwner(`回复请示 ${qM[1]} 失败：${err?.message ?? String(err)}`);
        return { handled: true, type: 'ask_owner_reply', ok: false, error: err?.message ?? String(err) };
      }
    }
    return { handled: false };
  };

  const runHousekeeping = (opts = {}) => {
    try { purgeExpiredDelegationMaterials({ dataDir: paths.dataDir, db: workLedger.db, now: opts?.now || Date.now() }); } catch {}
    return runHousekeepingCore({
      paths,
      memoryService,
      workLedger,
      initiativeStore,
      logger,
      ...opts,
    });
  };
  let sharedHelperSerial = 0;
  const nextHelperSerial = () => ++sharedHelperSerial;
  const textHelper = createTextHelper({
    getConfig, client: llmClient, usage: usageLedger, logger, nextSerial: nextHelperSerial,
    isStopped: () => eventBus.isStopped() || eventBus._draining,
    send: (id,segments) => governor.runSend({executionPrincipal:'owner'},
      {kind:'message',target:'private:'+id},()=>onebot.sendPrivateMsg(id,segments)),
  });
  const subbrainHeavyQueue = new HeavyTaskQueue({
    roleId: String(getConfig()?.characterId || 'default'),
    lockPath: getConfig()?.media?.resources?.heavyLockPath || defaultHeavyLockPath(),
  });
  const sendSubbrainFile = async (id, artifact, opts = {}) => {
    if (typeof opts?.verifyBeforeSend === 'function') opts.verifyBeforeSend();
    if (typeof onebot?.uploadPrivateFile !== 'function') {
      throw Object.assign(new Error('当前 OneBot 适配器不支持 uploadPrivateFile，文件未发送'), {
        code: 'qq_file_delivery_unavailable',
        notSent: true,
      });
    }
    const rawPath = String(artifact?.path || '').trim();
    if (!rawPath) {
      throw Object.assign(new Error('缺少受控文件路径'), {
        code: 'artifact_expired_or_missing',
        notSent: true,
      });
    }
    const allowedDirs = [
      path.join(paths.mediaDir, 'subbrain-tables'),
      path.join(paths.mediaDir, 'subbrain-clips'),
    ];
    const resolveControlledFile = () => {
      let resolvedPath;
      try {
        resolvedPath = fs.realpathSync(rawPath);
      } catch {
        throw Object.assign(new Error('文件产物已过期或已清理'), {
          code: 'artifact_expired_or_missing',
          notSent: true,
        });
      }
      const insideAllowed = allowedDirs.some((dir) => {
        try {
          const rootReal = fs.realpathSync(dir);
          const cmpT = process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
          const cmpR = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
          return cmpT === cmpR || cmpT.startsWith(cmpR + path.sep);
        } catch {
          return false;
        }
      });
      if (!insideAllowed) {
        throw Object.assign(new Error('拒绝上传受控目录外的文件路径'), {
          code: 'artifact_path_denied',
          notSent: true,
        });
      }
      const bytes = fs.readFileSync(resolvedPath);
      if (!bytes.length || bytes.length > 32 * 1024 * 1024) {
        throw Object.assign(new Error('文件产物大小无效或超限'), {
          code: 'artifact_size_invalid',
          notSent: true,
        });
      }
      if (artifact.sha256) {
        const actualHash = crypto.createHash('sha256').update(bytes).digest('hex');
        if (actualHash !== artifact.sha256) {
          throw Object.assign(new Error('文件产物校验和已变化，拒绝发送'), {
            code: 'artifact_expired_or_missing',
            notSent: true,
          });
        }
      }
      const safeName = path.basename(String(artifact.name || path.basename(resolvedPath))).replace(/[\u0000-\u001f\u007f]/g, '_').slice(0, 120) || 'artifact.bin';
      return { bytes, safeName };
    };
    // Pre-governance fast fail before entering governor queue
    resolveControlledFile();
    return await governor.runSend(
      { executionPrincipal: 'owner' },
      { kind: 'file', target: 'private:' + id },
      () => {
        // Post-governance final boundary: re-verify authorization, switches, emergency stop & file integrity
        if (typeof opts?.verifyBeforeSend === 'function') opts.verifyBeforeSend();
        const { bytes, safeName } = resolveControlledFile();
        return onebot.uploadPrivateFile(id, { file: 'base64://' + bytes.toString('base64'), name: safeName });
      },
    );
  };
  const subbrains = createSubbrainManager({
    paths,
    getConfig,
    isStopped: () => eventBus.isStopped() || eventBus._draining,
    send: (id, segments, opts = {}) => {
      if (typeof opts?.verifyBeforeSend === 'function') opts.verifyBeforeSend();
      return governor.runSend(
        { executionPrincipal: 'owner' },
        { kind: 'message', target: 'private:' + id },
        () => {
          if (typeof opts?.verifyBeforeSend === 'function') opts.verifyBeforeSend();
          return onebot.sendPrivateMsg(id, segments);
        },
      );
    },
    sendFile: sendSubbrainFile,
    client: llmClient,
    usage: usageLedger,
    logger,
    heavyQueue: subbrainHeavyQueue,
    textHelper,
    nextSerial: nextHelperSerial,
    onebot,
    ...(subbrainAdapters && typeof subbrainAdapters === 'object' ? subbrainAdapters : {}),
  });
  eventBus.onEmergencyStop = () => { textHelper.stop(); subbrains.stop(); };
  const qqWs = new QqWsTrigger({ textHelper, subbrains, reminderService, delegationService, getConfig, socialStore, waitQueue, memoryService, inboxStore, eventBus, logger, onOwnerCommand, mind, onebot, paths });
  qqWs.onLifeActionFeedback=info=>lifeActionLoop.recordOwnerFeedback(info);
  qqWs.onOwnerInquiryInbound=async info=>{const r=await ownerInquiry.onInbound(info);if(r?.ok===true)lifeActionLoop.nudge();return r;};
  const scheduler = new LiteScheduler({ paths, getConfig, eventBus, outbox, onebot, memoryService, inboxStore, askDream, mind, logger, governor, runHousekeeping, delegationService, purgeExpiredDelegations: ({ now }) => purgeExpiredDelegationMaterials({ dataDir: paths.dataDir, db: workLedger.db, now }) });

  const runtimeRoleId = () => String(getConfig()?.characterId || getConfig()?.role || 'default');
  const mainLoopsBusy = () => Boolean(autonomy?.running || initiativeCoordinator?.busy || workRunner?.busy || autonomy?.freeInFlight || lifeActionLoop?.running);
  const getRuntimeState = () => {
    let budget = null; try { budget = backgroundBudget ? backgroundBudget.status({ roleId: runtimeRoleId(), now: Date.now() }) : null; } catch {}
    const pending = Boolean(runtimeState.pending || (backgroundStarted && mainLoopsBusy()));
    return { ...runtimeState, pending, generation: runtimeGeneration, backgroundStarted, budget, nextEligibleAt: budget?.nextEligibleAt || runtimeState.nextEligibleAt || null };
  };
  const stopMainLoops = () => {
    try { autonomy.stop(); } catch {}
    try { workRunner?.stop(); } catch {}
    try { initiativeCoordinator?.stop(); } catch {}
  };
  reconcileRuntime = ({ reason = 'manual' } = {}) => {
    const verdict = validateBudgetConfig(getConfig());
    runtimeGeneration += 1;
    runtimeState.reason = reason; runtimeState.switchedAt = Date.now(); runtimeState.generation = runtimeGeneration;
    stopMainLoops();
    const desired = !verdict.ok ? 'conflict' : (getConfig()?.coordinator?.enabled === true ? 'coordinator' : (getConfig()?.autonomy?.enabled === true ? 'legacy' : 'disabled'));
    runtimeState.desired = desired;
    if (!verdict.ok) { runtimeState.effective = 'disabled'; runtimeState.pending = false; runtimeState.lastError = verdict.errors.map((e) => e.field + (e.reason ? ':' + e.reason : '')).join(',') || 'invalid_budget_config'; return { ...getRuntimeState(), ok: false }; }
    if (!backgroundStarted) { runtimeState.effective = 'not_started'; runtimeState.pending = false; runtimeState.lastError = ''; return { ...getRuntimeState(), ok: true }; }
    try {
      if (desired === 'coordinator') initiativeCoordinator.start();
      else if (desired === 'legacy') { autonomy.start(); workRunner?.start(); }
      runtimeState.effective = desired; runtimeState.lastError = ''; runtimeState.pending = mainLoopsBusy();
      runtimeState.nextEligibleAt = getRuntimeState().nextEligibleAt;
      try { logger?.info?.('runtime', 'reconciled', { reason, desired, effective: runtimeState.effective, generation: runtimeGeneration }); } catch {}
      return { ...getRuntimeState(), ok: true };
    } catch (err) {
      stopMainLoops(); runtimeState.effective = 'disabled'; runtimeState.pending = false; runtimeState.lastError = 'start_failed:' + (err?.code || err?.message || 'error');
      return { ...getRuntimeState(), ok: false };
    }
  };

  return {
    paths,
    getConfig,
    updateConfig,
    reloadConfig,
    getRuntimeState,
    reconcileRuntime: (opts) => reconcileRuntime(opts || {}),
    logger,
    memoryService,
    runHousekeeping,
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
    backgroundBudget,
    governor,
    artifacts,
    workLedger,
    delegationService,
    get workRunner() { return workRunner; },
    initiativeStore,
    get initiativeCoordinator() { return initiativeCoordinator; },
    sessionStore,
    turnTraceStore,
    rssStore,
    tiebaService,
    reminderService,
    reminderRunner, life, lifeActionLoop, deepseekBalance, ownerInquiry,
    voiceService,
    voiceRunner,
    audioWorkbench,
    askDream,
    llmClient,
    onebot,
    outbox,
    registry,
    agentLoop,
    subbrains,
    townBridge,
    townApi,
    eventBus,
    autonomy,
    autonomyJournal,
    mind,
    qqWs,
    scheduler,
    startBackground() {
      if (!backgroundAuxStarted) {
        backgroundAuxStarted = true; backgroundStarted = true;
        qqWs.start(); scheduler.start(); mind.start();
        try { if (getConfig().reminders?.importLegacy !== false) reminderService.importLegacyTodos(); } catch (err) { logger?.warn('reminders', 'legacy_import_failed', { error: String(err?.message || err).slice(0, 120) }); }
        reminderRunner.start(); life.start(); voiceRunner.start();
        townBridge.start().catch((err) => logger.warn('town', 'town.bridge.start_failed', { error: err?.message || String(err) }));
        const checkOptional = async () => {
          const missing = [];
          for (const [name, spec] of [['@resvg/resvg-js', '@resvg/resvg-js'], ['pdfjs-dist', 'pdfjs-dist/legacy/build/pdf.mjs'], ['js-yaml', 'js-yaml'], ['exceljs', 'exceljs'], ['docx', 'docx'], ['pptxgenjs', 'pptxgenjs']]) {
            try { await import(spec); } catch { missing.push(name); }
          }
          if (missing.length) logger?.warn('system', 'deps.optional_missing', { missing, hint: '可在项目根目录运行 npm install 安装可选依赖（PDF 解析与绘图渲染依赖它们）' });
        };
        checkOptional().catch(() => {});
      }
      return reconcileRuntime({ reason: 'startBackground' });
    },
    stop() {
      textHelper.stop();
      subbrains.stop();
      try { subbrainHeavyQueue.dispose(); } catch {}
      backgroundStarted = false; backgroundAuxStarted = false; runtimeGeneration += 1;
      runtimeState = { ...runtimeState, effective: 'stopped', pending: false };
      life.stop();
      qqWs.stop();
      scheduler.stop();
      stopMainLoops();
      mind.stop();
      try { reminderRunner.stop(); } catch {}
      try { reminderService.close(); } catch {}
      try { voiceRunner.stop(); } catch {}
      try { voiceService.close(); } catch {}
      try { audioWorkbench.close(); } catch {}
      townBridge.stop().catch(() => {});
      try { tiebaService.close(); } catch {}
      try { socialStore.flush(); } catch {}
      memoryService.close();
      try { workLedger.close(); } catch {}
      try { initiativeStore.close(); } catch {}
    },
  };
}
