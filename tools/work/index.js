import { WorkError } from '../../core/work/ledger.js';

export const WORK_TOOL_SPEC = {
  name: 'work',
  category: 'work',
  categoryLabel: '受托工作',
  subGroup: 'work.ledger',
  subLabel: '工作台账',
  overview: 'work: 记录主人明确委托的工作、验收标准、到期检查与证据；生成产物用 office，工作报告中只提交声明，由宿主核验后才可完成。',
  description: '受托工作台账（主人管理用，经 tool_use 按需访问）。只有主人明确委托且同意跟进时才 create；保存原始要求 sourceText 和逐条可验证的验收标准 acceptanceCriteria；不要自动把所有聊天记成任务。create 默认不自动推进，显式 autoFollowUp=true 且 nextCheckAt 到期才运行。list/get 查状态、下一步、证据、尝试与费用。update/pause/resume/cancel 由主人明确决定。工作运行内只能用 action=report 提交完成主张（status completed_candidate/progress/waiting_owner/blocked、summary，progress 须 nextStep，完成须 evidence:[{kind:"artifact",artifactId,version,covers:["C1"]}] 或已确认回执），宿主验证后才改状态；模型不能直接验收。后台工作仅可读检索并创建受管 Office 产物，不能外发消息、改动记忆或自改配置。',
  actions: ['status', 'list', 'get', 'create', 'update', 'pause', 'resume', 'cancel', 'report'],
  example: '{"action":"report","report":{"status":"completed_candidate","summary":"已生成对照表","evidence":[{"kind":"artifact","artifactId":"art_...","version":1,"covers":["C1"]}]}}',
  firstUseNotice: '【工作台账】主人可用 status/list/get/create/update/pause/resume/cancel；主人验收只在控制台 POST /api/work/:id/accept 由宿主执行，work 工具不开放完成动作。创建前必须确有主人明确委托；推进需显式同意跟进。在到期工作运行内，用 action=report 提交报告与证据引用，不要把报告当作已完成；可引用的 artifact 必须是本轮由宿主绑定生成且可回读的受管文件。不要伪造产物名/回执号，不要尝试 force/go，后台 run 的对外写动作会被治理拒绝。',
  parameters: { type: 'object', properties: {
    action: { type: 'string', enum: ['status', 'list', 'get', 'create', 'update', 'pause', 'resume', 'cancel', 'report'] },
    id: { type: 'string', description: '工作项 id（get/update/pause/resume/cancel）。' },
    status: { type: 'string', description: 'list 的可选状态过滤。' }, limit: { type: 'integer', description: 'list 返回上限 1–100。' },
    title: { type: 'string', description: 'create 的短标题。' }, sourceText: { type: 'string', description: 'create 必须保留主人原始要求。' },
    acceptanceCriteria: { type: 'array', items: { type: 'string' }, description: 'create 的验收标准（1–12 条）；工作运行中引用时编号依次为 C1、C2…。' },
    autoFollowUp: { type: 'boolean', description: '仅当主人明确同意自动跟随时为 true；否则等待主人明确操作。' },
    nextCheckAt: { type: 'string', description: '下次到期时间（ISO 时间）；update 可传 null 清除。' }, nextStep: { type: 'string', description: '下一次要做的具体动作。' },
    priority: { type: 'integer', description: '−10…10。' }, maxRoundsPerRun: { type: 'integer', description: '每次运行最多模型轮次 1–8。' }, timeBudgetMs: { type: 'integer', description: '单次时长预算毫秒 1000–600000。' }, maxCostPerRunCny: { type: 'number', description: '单次费用预算人民币 0–5。' },
    note: { type: 'string', description: 'pause/resume/cancel 给审计的短说明。' },
    report: { type: 'object', description: 'action=report 的报告：status completed_candidate|progress|waiting_owner|blocked；summary；progress 时 nextStep；evidence 数组（artifact{artifactId,version,covers} 或 receipt{receiptId,covers}）；可选 blockers/notes。' },
  }, required: ['action'] },
};

const OWNER_PATCH_KEYS = ['nextStep', 'nextCheckAt', 'priority', 'maxRoundsPerRun', 'timeBudgetMs', 'maxCostPerRunCny', 'autoFollowUp'];
function oneLine(value, max = 300) { return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max); }

// 该网关不含 accept：主人验收只能由控制台宿主路由直接调用台账；模型不能替主人点验收。
export function createWorkTool({ ledger, runner = null, delegationService = null, getConfig = () => ({}), now = () => Date.now() } = {}) {
  if (!ledger) throw new WorkError('work 工具需要工作台账', 'work_config_error');
  const tool = async function workTool(args = {}, ctx = {} ) {
    const act = String(args?.action || '').trim().toLowerCase();
    if (!act) throw new WorkError('work 需要 action（status/list/get/create/update/pause/resume/cancel/report）', 'work_action_missing');
    if (act === 'report') {
      if (!runner || typeof runner.reportFromTool !== 'function') throw new WorkError('工作执行器尚未启用', 'work_runner_unavailable');
      const report = args.report && typeof args.report === 'object' && !Array.isArray(args.report) ? args.report : args;
      return runner.reportFromTool(ctx, report);
    }
    if (ctx?.isOwner !== true || ctx?.autonomySelf === true) throw new WorkError('工作台账只能由主人管理；后台运行只能提交 report', 'work_owner_only');
    if (act === 'status') {
      const enabled = getConfig()?.work?.enabled === true;
      return { ok: true, action: 'status', counts: ledger.counts(), nextDue: ledger.nextDue(now()), running: Boolean(runner?.busy), lastTick: runner?.lastTickSummary || null, enabled, config: { enabled } };
    }
    if (act === 'list') {
      const items = ledger.list({ status: oneLine(args.status, 40), limit: args.limit });
      const delegations = delegationService?.listSafeByWorkItems?.(items.map((x) => x.id)) || {};
      return { ok: true, action: 'list', items, counts: ledger.counts(), ...(Object.keys(delegations).length ? { delegations } : {}) };
    }
    if (act === 'get') {
      const id = oneLine(args.id, 120); if (!id) throw new WorkError('work get 需要 id', 'work_invalid_input');
      const item = ledger.get(id);
      const delegation = delegationService?.getSafeByWorkItem?.(id) || null;
      return { ok: true, action: 'get', item, runs: ledger.listRuns(id, 20), audit: ledger.auditTrail(id, 50), ...(delegation ? { delegation } : {}) };
    }
    if (act === 'create') {
      const forbiddenRecipientKeys = ['target', 'to', 'recipient', 'ownerQQ', 'targetOwnerQQ', 'conversationKey', 'targetConversationKey'];
      if (forbiddenRecipientKeys.some((k) => Object.prototype.hasOwnProperty.call(args, k))) {
        throw new WorkError('工作项不允许通过工具参数指定收件人或目标会话', 'work_recipient_forbidden');
      }
      if (delegationService && ctx?.isOwner === true && String(ctx?.conversationKey || '').startsWith('private:')) {
        const cfg = getConfig() || {};
        if (cfg?.work?.delegation?.enabled === true && delegationService.isEnabled?.() !== false) {
          const existingDlg = delegationService.findActiveByScope?.({
            roleId: String(cfg.characterId || cfg.role || 'default'),
            ownerQQ: String(cfg.ownerQQ || ''),
            conversationKey: String(ctx.conversationKey),
            sourceMessageId: String(ctx.requestMessageId || ''),
          });
          if (existingDlg) {
            return { ok: true, action: 'create', reused: true, delegationId: existingDlg.delegationId, item: ledger.get(existingDlg.workItemId) };
          }
        }
      }
      const item = ledger.create({ title: args.title, sourceText: args.sourceText, acceptanceCriteria: args.acceptanceCriteria, autoFollowUp: args.autoFollowUp === true, nextCheckAt: args.nextCheckAt, nextStep: args.nextStep, priority: args.priority, maxRoundsPerRun: args.maxRoundsPerRun, timeBudgetMs: args.timeBudgetMs, maxCostPerRunCny: args.maxCostPerRunCny, sourceChannel: 'owner_console' });
      return { ok: true, action: 'create', item };
    }
    if (act === 'update') {
      const id = oneLine(args.id, 120); if (!id) throw new WorkError('work update 需要 id', 'work_invalid_input');
      const patch = {}; for (const k of OWNER_PATCH_KEYS) if (Object.prototype.hasOwnProperty.call(args, k)) patch[k] = args[k];
      if (patch.autoFollowUp !== undefined) patch.autoFollowUp = args.autoFollowUp === true;
      const item = ledger.updateItem(id, patch);
      return { ok: true, action: 'update', item };
    }
    if (act === 'pause' || act === 'resume' || act === 'cancel') {
      const id = oneLine(args.id, 120); if (!id) throw new WorkError('work ' + act + ' 需要 id', 'work_invalid_input');
      const target = act === 'pause' ? 'paused' : act === 'resume' ? 'open' : 'cancelled';
      const note = oneLine(args.note, 500);
      const item = ledger.setStatusByOwner(id, target, { by: 'owner_tool', note });
      const delegation = delegationService?.syncWorkItemStatus?.(item.id, item.status, { by: 'owner_tool', reason: note }) || null;
      return { ok: true, action: act, item, ...(delegation ? { delegation } : {}) };
    }
    if (act === 'accept') throw new WorkError('主人验收必须经控制台工作项的明确验收操作完成', 'work_owner_console_required');
    throw new WorkError('未知 work 动作：' + act, 'work_unknown_action');
  };
  return tool;
}

export default createWorkTool;
