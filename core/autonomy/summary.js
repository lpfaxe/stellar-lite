import { normalizeAutonomyConfig, inQuietHours, localDayKey } from './store.js';
import { buildAutonomyMetrics } from './metrics.js';
import { summarizeResources, resolveResourceRoot } from '../maintenance/resource-summary.js';
import { readActivityTelemetry } from './activity-telemetry.js';
import { computeSocialNeed } from '../life/social-need.js';
import { computeNoReplyState, collectOwnerProactiveTimes } from '../initiative/no-reply.js';
import { SocialSeedJournal } from './social-seeds.js';
import { appraiseText } from '../mind/affect.js';

const LABEL = { conflict:'调度冲突', stopped:'已急停', disabled:'自主探索已关闭', shadow:'影子观察', legacy:'旧自主模式', quiet:'安静时段', budget:'预算不足', busy:'正在忙', failed:'上次执行失败', progress:'最近取得进展', resting:'主动休息', waiting_update:'等待新资料', no_candidate:'还没有自己的方向', ready:'准备好了' };

// 只读、结构化、可直接给控制台首页使用；不含模型正文、提示词、URL 参数或凭据。
export function buildAutonomySummary(app, { now = Date.now() } = {}) {
  const cfg = app?.getConfig?.() || {};
  const ac = normalizeAutonomyConfig(cfg.autonomy);
  const co = cfg?.coordinator || {};
  let coordinator = null;
  try { coordinator = app?.initiativeCoordinator?.status?.(now) || null; } catch {}
  let journal = null;
  try { journal = app?.autonomyJournal?.summary?.({ now }) || null; } catch {}
  let exploration = null; let plan = null;
  try { exploration = app?.life?.exploreView?.({ now }) || null; plan = app?.life?.planTimes?.(now) || null; } catch {}
  // 主人聊天 P95 来自既有脱敏回合追踪（只取近7天未失败的主人会话），没有样本就保持 null，不拿其他类型回合凑数。
  let ownerChatLatencies=[];
  try { const traces=app?.turnTraceStore?.list?.(200) || []; ownerChatLatencies=traces.filter(t=>t && !t.failed && Number(t.durationMs)>=0 && Number(t.at)>=now-7*24*3600_000 && String(t.sessionKey||'').startsWith('owner:')).map(t=>Number(t.durationMs)); } catch {}
  let notesMeta=null;
  try { const listed=app?.notesStore?.list?.({limit:200}); if(Array.isArray(listed?.notes)) notesMeta=listed.notes.map(n=>({id:n.id,title:n.title,updatedAt:n.updatedAt,hash:n.hash,sourceRefs:n.sourceRefs})); } catch {}
  let activityTelemetry=null;
  try { activityTelemetry=readActivityTelemetry({stateDir:String(app?.paths?.stateDir||''),role:String(cfg.characterId || journal?.role || ''),now,windowDays:7}); } catch {}
  let activitySkipCounts=activityTelemetry?.skipCounts ?? null;
  try { if(!activitySkipCounts) activitySkipCounts=app?.activityLedger?.summary?.({now}) ?? null; } catch {}
  const lifeCfg=cfg?.life||{};
  if (journal?.metrics && typeof app?.autonomyJournal?.list==='function') { try { journal.metrics=buildAutonomyMetrics(app.autonomyJournal.list({limit:1000}), { now, windowDays: 7, role: String(cfg.characterId || journal.role || ''), ownerChatLatencies, life:app?.life, notes:notesMeta, skipCounts:activitySkipCounts, details:activityTelemetry?.details||null, backoffMs:Math.max(1,Number(lifeCfg.projectBackoffMinutes)||30)*60000, recoveryMs:Math.max(1,Number(lifeCfg.projectRecoveryMinutes)||1440)*60000 }); } catch {} }
  let runtime=null; try { runtime=app?.getRuntimeState?.()||null; } catch {}
  if(journal?.metrics?.v2&&runtime?.budget?.counts){ journal.metrics.v2.proactiveSends=Number(runtime.budget.counts.outboundConfirmed)||0; }
  let drives=[]; try { drives=app?.life?.snapshot?.()?.drives||[]; } catch {}
  const conflict = co.enabled === true && cfg?.autonomy?.enabled === true;
  const exploreMode = ['off','shadow','on'].includes(co.exploreWhenIdle) ? co.exploreWhenIdle : 'off';
  let lifeActions=null,lifeSocial=null; try { lifeActions=app?.lifeActionLoop?.snapshot?.()||null; if(lifeActions?.enabled)lifeSocial=app?.lifeActionLoop?.socialSummary?.(now)||null; } catch {}
  const stopped = Boolean(coordinator?.stopped || app?.eventBus?.isStopped?.());
  const quiet = coordinator?.quietHours?.active ?? inQuietHours(now, ac.quietHours);
  const latest = journal?.latest || null;
  let budgetExhausted = false; try { const b=app?.usageLedger?.checkBudget?.('other'); if (b && b.allowed === false) budgetExhausted=true; } catch {}
  let actualAt = 0; try { const n=Number(app?.autonomy?.store?.nextFreeAt?.())||0; if (n>now) actualAt=n; } catch {}
  const pending = Number(journal?.pending) || 0; const active = coordinator?.explore?.active === true; const running = coordinator?.running === true;
  let busWork = false; try { busWork=app?.eventBus?.hasSessionWork?.('autonomy:free')===true; } catch {}
  let state = 'ready'; let stateDetail = '';
  if (conflict) { state='conflict'; stateDetail='旧自主与协调器不能同时开启，请到运行模式只保留一套'; }
  else if (stopped) { state='stopped'; stateDetail='紧急停止生效中，任何自主回合都不会启动'; }
  else if (!co.enabled && !cfg?.autonomy?.enabled) { state='disabled'; stateDetail='协调器与旧自主都未开启'; }
  else if (!co.enabled && cfg?.autonomy?.enabled) { state='legacy'; stateDetail='沿用旧自主/工作定时器，新动机规则只提供预览'; }
  else if (cfg?.autonomy?.enabled) { state='conflict'; stateDetail='旧自主与协调器同时开启，两套都未运行'; }
  else if (exploreMode === 'off') { state='disabled'; stateDetail='空闲探索关闭：只处理已有工作'; }
  else if (exploreMode === 'shadow') { state='shadow'; stateDetail='影子只本地计算候选和依据，不调用模型也不执行工具'; }
  else if (quiet) { state='quiet'; stateDetail='安静时段，不唤醒模型；到时段结束后再由门禁决定'; }
  else if (budgetExhausted) { state='budget'; stateDetail='可用预算不足，本轮不启动模型'; }
  else if (pending>0 || running || busWork) { state='busy'; stateDetail='有回合正在执行或队列中有活，先不重复占用'; }
  else if (latest && ['failed','unknown'].includes(latest.outcome)) { state='failed'; stateDetail=latest.outcome==='unknown'?'上次回执未知，不会自动重试同一回合一味扣费':'上次自由活动失败；等退避和门禁后再试'; }
  else if (latest && latest.outcome === 'progress' && now - Number(latest.at || 0) <= 6*3600_000) { state='progress'; stateDetail='上次自由活动有宿主核验到的新进展'; }
  else if (!exploration) { state='ready'; stateDetail='已通过基础门禁，等待调度器安排'; }
  else if (exploration.available && exploration.reason === 'cold_start') { state='no_candidate'; stateDetail='还没有自己的方向，可从一个小步骤开始'; }
  else if (exploration.available) { state='ready'; stateDetail='有达到阈值的自己的方向，等待实际调度'; }
  else if (exploration.reason === 'below_threshold') { state='resting'; stateDetail='所有可选方向都没达到动机阈值，先休息，不调用模型：'+(exploration.explanation?.summary||''); }
  else if (exploration.reason === 'project_cooldown') { state='waiting_update'; stateDetail='方向还没到下次检查时间，或有来源处于退避；现在不调用模型'; }
  else if (exploration.reason === 'disabled') { state='disabled'; stateDetail='生活工具已停用或后台关闭'; }
  else { state='resting'; stateDetail='当前没有可派发的方向，先休息'; }
  let nextCheckAt = exploration?.reason === 'below_threshold' ? Number(exploration.nextEligibleAt)||0 : Number(plan?.nextCheckAt)||0;
  let headline = conflict ? '调度冲突：旧自主与协调器同时开启，两套都未运行'
    : stopped ? '自主调度已急停'
    : (!co.enabled ? '协调器未启用，沿用传统自主/工作定时器' : (cfg?.autonomy?.enabled === true ? '旧自主模式接管空闲时间' : (exploreMode === 'off' ? '空闲探索未开启' : (exploreMode === 'shadow' ? '空闲探索影子观察中（不调用模型）' : (latest ? (latest.outcome === 'progress' ? '上一次自由活动取得进展' : latest.decision === 'dispatched' ? '上一次自由活动已结束' : '等待下一次合适的空闲时机') : '尚未产生自由活动决策')))));
  if(lifeActions?.enabled){
    const lifeNext=Number(lifeActions.nextAt)||0;
    if(lifeNext>now)nextCheckAt=[nextCheckAt,lifeNext].filter(x=>x>now).sort((a,b)=>a-b)[0]||0;
    // The independent research queue being empty no longer means the life lane is dead.
    if(!conflict&&!stopped&&!quiet&&!budgetExhausted&&['resting','no_candidate','ready','failed','disabled','shadow','waiting_update'].includes(state)){
      const last=lifeActions.lastAction||{};
      if(lifeActions.ok===false){state='failed';stateDetail='生活行动记录暂不可用；不会绕过门禁重发。';headline='生活行动等待核对';}
      else if(lifeActions.mode==='shadow'){state='shadow';stateDetail='新生活行动仅观察，暂不执行外部动作；研究方向仍独立。';headline='生活机会观察中';}
      else if(lifeActions.paused){state='resting';stateDetail='生活行动已暂停，保留已有记录。';headline='生活行动已暂停';}
      else if(['observed','confirmed','published'].includes(last.status)&&now-Number(last.at||0)<6*3600_000){
        state='progress';stateDetail='生活行动已有真实观察或确认回执；完整事件与反馈在自主生活页。';headline='完成了一次生活行动';
      }else if(['unknown','failed'].includes(last.status)&&now-Number(last.at||0)<6*3600_000){
        state='failed';stateDetail='生活行动失败或回执未知；不会自动重发，等待下次符合门禁的机会。';headline='生活行动等待回执或退避';
      }else{state='waiting_update';stateDetail='没有研究项目也会按门禁重新检查真实目标、公开元数据、草稿与主人反馈；没有有价值的候选就休息。';headline='等待下一次真实生活机会';}
    }
  }
  const showActivityBoard=process.env.STELLAR_LITE_ACTIVITY_BOARD!=='0' && cfg?.autonomy?.activityBoard!==false;
  let resources=null;
  try {
    if (showActivityBoard && (app?.paths?.dataDir || app?.paths?.localBackupRoot)) {
      const root=resolveResourceRoot({root:app.paths.localBackupRoot||'',dataDir:app.paths.dataDir||'',env:process.env});
      resources=summarizeResources({root,now,cacheTtlMs:60000});
    } else if (showActivityBoard) resources={ok:false,available:false,readOnly:true,deletePerformed:false,freeBytes:null,totalBytes:null,lastBackupAt:null,recoverableBatches:0,retentionCandidateBatches:0,sevenDayGrowthBytes:null,sevenDayGrowthKnown:false};
  } catch { if (showActivityBoard) resources={ok:false,available:false,readOnly:true,deletePerformed:false,freeBytes:null,totalBytes:null,lastBackupAt:null,recoverableBatches:0,retentionCandidateBatches:0,sevenDayGrowthBytes:null,sevenDayGrowthKnown:false}; }
  const activity=showActivityBoard?(journal?.metrics?.quality||null):null;
  let social = {
    today: { proactiveSent: 0, seedsShadow: 0, seedsFiltered: {} },
    last7d: { proactiveSent: 0, ownerReplied6h: 0, replyRate: 0, ownerPositive: 0, positiveRate: 0 },
    need: null,
    needEnabled: ac.social?.needEnabled === true,
    noReply: { mode: 'fixed', streak: 0, hoursCurrent: 36, cooldownUntil: 0, active: false, backoffTiers: null },
  };
  if(!lifeActions?.enabled) try {
    const DAY_MS = 24 * 3600_000;
    const HOUR_MS = 3600_000;
    const todayKey = localDayKey(now);
    const fromMs = now - 7 * DAY_MS;
    const fr = cfg?.friend && typeof cfg.friend === 'object' ? cfg.friend : {};
    const ownerQQ = String(cfg?.ownerQQ || '').trim();
    const ownerKey = ownerQQ ? 'private:' + ownerQQ : '';
    let conv = null;
    if (ownerKey && app?.socialStore) {
      try {
        conv = app.socialStore.data?.conversations && Object.prototype.hasOwnProperty.call(app.socialStore.data.conversations, ownerKey)
          ? app.socialStore.data.conversations[ownerKey]
          : (typeof app.socialStore.get === 'function' ? app.socialStore.get(ownerKey) : null);
      } catch {}
    }
    const ownerIncomingAt = Number(conv?.lastIncomingAt) || 0;
    const ownerAiReplyAt = Number(conv?.lastAiReplyAt) || 0;
    let friendDeliveries = [];
    try { friendDeliveries = app?.initiativeStore?.listFriendDeliveries?.(100) || []; } catch {}
    let autonomyHistory = [];
    try { autonomyHistory = Array.isArray(app?.autonomy?.store?.load?.().history) ? app.autonomy.store.load().history : []; } catch {}
    const noReply = computeNoReplyState({
      now,
      ownerIncomingAt,
      friendDeliveries,
      autonomyHistory,
      ownerQQ,
      noReplyCooldownHours: fr.noReplyCooldownHours ?? 36,
      noReplyBackoffHours: fr.noReplyBackoffHours ?? null,
    });
    const proactiveTimes = collectOwnerProactiveTimes({ friendDeliveries, autonomyHistory, ownerQQ });
    const todaySent = proactiveTimes.filter((t) => localDayKey(t) === todayKey).length;
    const weekSentTimes = proactiveTimes.filter((t) => t >= fromMs && t <= now + 60_000).sort((a, b) => a - b);
    const ownerMsgs = (Array.isArray(conv?.recentMessages) ? conv.recentMessages : [])
      .filter((m) => m && !m.isSelf && Number(m.at) > 0)
      .sort((a, b) => Number(a.at) - Number(b.at));
    let ownerReplied6h = 0;
    let ownerPositive = 0;
    for (const t of weekSentTimes) {
      const reply = ownerMsgs.find((m) => Number(m.at) > t && Number(m.at) - t <= 6 * HOUR_MS);
      if (reply) {
        ownerReplied6h += 1;
        const text = String(reply.plain || reply.text || '');
        if (text && appraiseText(text, { source: 'owner', now }).congruence > 0) ownerPositive += 1;
      }
    }
    let seedsShadow = 0;
    const seedsFiltered = {};
    const stateDir = String(app?.paths?.stateDir || '');
    if (stateDir) {
      try {
        const sj = app?.autonomy?.seedJournal || new SocialSeedJournal({ stateDir, now: () => now });
        const rows = sj.listRecent({ now, days: 1 });
        for (const row of rows) {
          if (localDayKey(Number(row.at) || 0) !== todayKey) continue;
          if (row.status === 'social_seed_shadow') seedsShadow += 1;
          if (row.filteredReasons && typeof row.filteredReasons === 'object') {
            for (const [k, v] of Object.entries(row.filteredReasons)) {
              seedsFiltered[k] = (seedsFiltered[k] || 0) + (Number(v) || 0);
            }
          }
        }
      } catch {}
    }
    const need = ac.social?.needEnabled === true
      ? computeSocialNeed({
        now,
        lastOwnerInteractionAt: Math.max(ownerIncomingAt, ownerAiReplyAt),
        lastProactiveAt: noReply.lastProactiveAt,
        lastProactiveReplied: noReply.lastProactiveReplied,
        noReplyBackoffHours: noReply.hoursCurrent,
        cfg: ac.social,
      })
      : null;
    const weekSent = weekSentTimes.length;
    social = {
      today: { proactiveSent: todaySent, seedsShadow, seedsFiltered },
      last7d: {
        proactiveSent: weekSent,
        ownerReplied6h,
        replyRate: weekSent ? Number((ownerReplied6h / weekSent).toFixed(4)) : 0,
        ownerPositive,
        positiveRate: weekSent ? Number((ownerPositive / weekSent).toFixed(4)) : 0,
      },
      need,
      needEnabled: ac.social?.needEnabled === true,
      noReply: {
        mode: noReply.mode,
        streak: noReply.streak,
        hoursCurrent: noReply.hoursCurrent,
        cooldownUntil: noReply.cooldownUntil > now ? noReply.cooldownUntil : 0,
        active: noReply.active,
        backoffTiers: noReply.backoffTiers,
      },
    };
  } catch {}
  else if(lifeSocial?.ok===true){
    const n=Number(lifeSocial.weekConfirmed)||0,reply=Number(lifeSocial.weekReplied)||0,positive=Number(lifeSocial.weekPositive)||0;
    social={today:{proactiveSent:Number(lifeSocial.todayConfirmed)||0,seedsShadow:0,seedsFiltered:{}},
      last7d:{proactiveSent:n,ownerReplied6h:reply,replyRate:n?Math.min(1,reply/n):0,ownerPositive:positive,positiveRate:n?Math.min(1,positive/n):0},
      need:lifeSocial.need||null,needEnabled:true,noReply:{mode:'receipt_linked',streak:lifeSocial.activeCooldown?1:0,hoursCurrent:36,cooldownUntil:lifeSocial.cooldownUntil||0,active:lifeSocial.activeCooldown===true,backoffTiers:null}};
  }
  const out = {
    ok: true, generatedAt: now, role: String(cfg.characterId || journal?.role || ''), activity, resources, social,
    lifeActions:lifeActions?{enabled:lifeActions.enabled,mode:lifeActions.mode,counts:lifeActions.counts,nextAt:lifeActions.nextAt,lastAction:lifeActions.lastAction}:null,
    headline, state, stateLabel: LABEL[state] || '待机', stateDetail, conflict, stopped, quiet, exploreMode,
    coordinatorEnabled: co.enabled === true, autonomyEnabled: cfg?.autonomy?.enabled === true, dryRun: co.dryRun !== false,
    active: coordinator?.explore?.active === true, budgetExhausted,
    exploration, plan, nextCheckAt, nextActualAt: actualAt,
    coordinator: coordinator ? {
      enabled: coordinator.enabled, dryRun: coordinator.dryRun, stopped: coordinator.stopped, running: coordinator.running,
      legacyParallelPrevented: coordinator.legacyParallelPrevented, explore: coordinator.explore,
      today: { modelRuns: coordinator.today?.modelRuns || 0, maxModelRunsPerDay: coordinator.today?.maxModelRunsPerDay || 0, workRuns: coordinator.today?.workRuns || 0, screeningCostCny: coordinator.today?.screeningCostCny || 0 },
      screenBackoffUntil: coordinator.screenBackoffUntil || null,
    } : null,
    journal,runtime,schedule:runtime?{desired:runtime.desired,effective:runtime.effective,pending:runtime.pending,lastError:runtime.lastError,nextEligibleAt:runtime.nextEligibleAt}:null,budget:runtime?.budget||null,drives,
  };
  if ((ac.social?.needEnabled === true||lifeActions?.enabled) && social.need) out.socialNeed = social.need;
  return out;
}
