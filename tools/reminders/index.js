import { ReminderError } from '../../core/reminders/service.js';
import { REPEATS } from '../../core/reminders/time.js';

const actions = ['create', 'list', 'reschedule', 'cancel', 'retry', 'complete', 'snooze'];
export const REMINDER_TOOL_SPEC = {
  name: 'reminder', category: 'reminders', categoryLabel: '主人待办提醒',
  categoryDesc: '主人本人私聊与控制台专用。按时投递到主人 QQ 私聊，支持单次及周期提醒。',
  subLabel: '待办提醒', overview: 'reminder: 主人私聊待办，支持周期、完成与延后。',
  description: '仅在主人明确要求后执行。create 传 text、dueAt 和可选 repeat。list(includeDone=true) 可查已发送记录。reschedule 改待发时间，complete 完成本次，snooze(id,dueAt) 延后已发送提醒。cancel 取消等待中的下次可终止周期。retry 只可在主人明确要求时手动重发失败或回执未知的提醒。',
  actions, example: '{"action":"create","text":"周会","dueAt":"明天 09:00","repeat":"weekly"}',
  firstUseNotice: '仅主人私聊或控制台可操作。不能指定目标。匹配多条先请主人选择。repeat 可用 daily 每天、weekly 每周、monthly 每月同日（短月用月末）、month_end 月末、every3 每三天、weekdays 周一到五。complete 结束本次，取消周期要 cancel 下一条 pending。回执未知请不要自动重发。',
  parameters: { type: 'object', properties: {
    action: { type: 'string', enum: actions }, text: { type: 'string', description: '提醒内容，1 到 300 字' },
    dueAt: { type: 'string', description: '首次或延后时间，如明天 09:00、30分钟后、ISO 或毫秒时间戳' },
    repeat: { type: 'string', enum: REPEATS, description: '仅创建时可用，默认单次。周一到五不含节假日调整。' },
    id: { type: 'string', description: '提醒 id（rm-...）' }, includeDone: { type: 'boolean' },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  }, required: ['action'] },
};

export function createReminderTool({ service } = {}) {
  if (!service) throw new Error('createReminderTool 需要 ReminderService');
  return async function reminderTool(args = {}, ctx = {}) {
    const act = String(args?.action || '').trim().toLowerCase();
    try {
      if (act === 'list') return service.list(args, ctx);
      let item;
      switch (act) {
        case 'create': item = service.create(args, ctx); break;
        case 'reschedule': item = service.reschedule(args.id, args, ctx); break;
        case 'cancel': item = service.cancel(args.id, ctx); break;
        case 'complete': item = service.complete(args.id, ctx); break;
        case 'snooze': item = service.snooze(args.id, args.dueAt, ctx); break;
        case 'retry': item = service.manualRetry(args.id, ctx); break;
        default: throw new Error('未知 reminder 动作：' + act + '，可用 ' + actions.join('/'));
      }
      return { ok: true, item };
    } catch (err) {
      if (err instanceof ReminderError) return { ok: false, code: err.code, message: err.message };
      throw err;
    }
  };
}
