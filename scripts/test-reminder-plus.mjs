import assert from 'node:assert/strict';
import { ReminderService, OWNER_CONSOLE_CONTEXT as owner } from '../core/reminders/service.js';
import { ReminderStore } from '../core/reminders/store.js';
import { formatReminderDueLabel, nextOccurrence, normalizeFirstDue } from '../core/reminders/time.js';
import { QqWsTrigger } from '../triggers/qq-ws.js';
import { createReminderTool } from '../tools/reminders/index.js';

function fixture() {
  let now = Date.UTC(2027, 0, 30, 1);
  const getConfig = () => ({ ownerQQ: '12345678', capabilities: { todo: true }, reminders: { timeZone: 'Asia/Shanghai' } });
  const calls = [];
  const onebot = { async sendPrivateMsg(id, body) { calls.push({ id, body }); return { message_id: String(calls.length) }; } };
  const store = new ReminderStore({ filePath: ':memory:', now: () => now });
  const svc = new ReminderService({ store, getConfig, onebot, now: () => now });
  const trigger = new QqWsTrigger({
    getConfig, onebot, reminderService: svc, waitQueue: { notifyInbound() {} },
    socialStore: { appendInbound() { return { st: {}, item: { at: now } }; } },
  });
  return { svc, trigger, store, calls, onebot, advance: n => { now += n; } };
}

export async function runReminderPlusTests({ testCase }) {
  await testCase('Reminder+ 日历周期、短月锚点、工作日与离线跳过', async () => {
    const tz = 'Asia/Shanghai';
    const dueAt = Date.UTC(2028,0,31,1);
    const next = (repeat, at = dueAt, now = at) => nextOccurrence({ repeat, anchorDay: 31, dueAt: at, timeZone: tz }, now);
    const label = t => formatReminderDueLabel(t, tz);
    const feb = next('monthly');
    assert.equal(label(feb), '2028-02-29 09:00');
    assert.equal(label(next('monthly', feb)), '2028-03-31 09:00');
    assert.equal(label(next('weekly')), '2028-02-07 09:00');
    assert.equal(label(next('every3')), '2028-02-03 09:00');
    assert.equal(label(next('daily', dueAt, Date.UTC(2028,2,26,2))), '2028-03-27 09:00');
    assert.equal(label(next('weekdays', Date.UTC(2028,1,4,1))), '2028-02-07 09:00');
    assert.equal(label(normalizeFirstDue({ dueAt: Date.UTC(2028,1,5,1), timeZone: tz }, 'weekdays').dueAt), '2028-02-07 09:00');
    assert.equal(label(normalizeFirstDue({ dueAt: Date.UTC(2028,1,5,1), timeZone: tz }, 'month_end').dueAt), '2028-02-29 09:00');
  });
  await testCase('Reminder+ 未知回执、手动重试与提前完成不会重复生成周期', async () => {
    const w = fixture();
    try {
      const svc = w.svc;
      const input = { text: '交电费', dueAt: '1分钟后', repeat: 'month_end' };
      const row = svc.create(input, owner);
      assert.equal(row.dueLabel, '2027-01-31 09:01');
      assert.equal(svc.create(input, owner).id, row.id);
      w.advance(86460000);
      w.onebot.sendPrivateMsg = async () => ({});
      assert.equal((await svc.tick()).unknown, 1);
      const next = w.store.child('next:' + row.id);
      assert.equal(next.dueAt, Date.UTC(2027,1,28,1,1));
      svc.manualRetry(row.id, owner);
      w.onebot.sendPrivateMsg = async () => ({ message_id: 'x' });
      assert.equal((await svc.tick()).sent, 1);
      assert.equal(w.store.countPending(), 1);
      svc.complete(next.id, owner);
      const march = w.store.child('next:' + next.id);
      assert.equal(march.dueAt, Date.UTC(2027,2,31,1,1));
      assert.equal(svc.complete(next.id, owner).deduped, true);
      svc.cancel(march.id, owner);
      assert.equal(w.store.countPending(), 0);
    } finally { w.svc.close(); }
  });
  await testCase('Reminder+ QQ 主人引用精确匹配回执、稍后提醒幂等、完成保留回执', async () => {
    const w = fixture();
    try {
      const row = w.svc.create({ text: '测试', dueAt: '1分钟后' }, owner);
      w.advance(60000);
      await w.svc.tick();
      const reply = text => w.trigger.ingestEvent({ key: 'private:12345678', userId: '12345678', plain: '[引用 角色：提醒：测试]\n' + text, replyCommand: text, replyToMessageId: '1' });
      assert.equal((await reply('半小时后再叫我')).handledCommand, 'reminder_reply');
      assert.equal((await reply('半小时后再叫我')).result.deduped, true);
      assert.equal(w.calls.length, 2);
      const later = w.store.child('later:' + row.id);
      assert.equal(later.dueAt, row.dueAt + 1800000);
      assert.equal((await reply('办好了')).result.ok, true);
      assert.equal(w.store.get(later.id).status, 'cancelled');
      assert.equal(w.store.get(row.id).messageId, '1');
      assert.equal(w.store.get(row.id).status, 'done');
      assert.equal(w.svc.handleReply({ messageId: '004', text: '完成' }, owner), null);
      assert.throws(() => w.svc.handleReply({ messageId: '1', text: '完成' }, { ...owner, audience: 'group' }), /主人/);
    } finally { w.svc.close(); }
  });
  await testCase('Reminder+ 工具直聊可用，拒绝伪来源和无效周期', async () => {
    const w = fixture();
    try {
      const call = createReminderTool({ service: w.svc });
      const ctx = { ...owner, claimSource: { trusted: true, eventType: 'chat', sessionKey: owner.sessionKey } };
      const input = { action: 'create', text: '开会', dueAt: '明天 10:00', repeat: 'weekly' };
      assert.equal((await call(input, ctx)).item.repeat, 'weekly');
      assert.equal((await call(input, { ...ctx, claimSource: {} })).code, 'reminder_owner_only');
      assert.equal((await call(input, { ...ctx, executionPrincipal: 'autonomy' })).code, 'reminder_owner_only');
      assert.equal((await call({ ...input, repeat: 'bad' }, ctx)).code, 'invalid_repeat');
    } finally { w.svc.close(); }
  });
}
