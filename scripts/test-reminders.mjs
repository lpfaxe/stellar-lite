import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ReminderService, ReminderError, isOwnerReminderContext } from '../core/reminders/service.js';
import { ReminderStore } from '../core/reminders/store.js';
import { parseReminderDueAt, formatReminderDueLabel } from '../core/reminders/time.js';

const OWNER = { isOwner: true, trusted: true, audience: 'owner', conversationKey: 'private:900000004', sessionKey: 'test:owner' };
function makeEnv(tmpRoot, { ownerQQ = '900000004', reminders = {} } = {}) {
  let clock = Date.UTC(2026, 11, 16, 2, 0, 0);
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'reminders-'));
  const calls = []; let err = null; let receipt = () => ({ message_id: 'mid-' + (calls.length) });
  const onebot = { async sendPrivateMsg(qq, message) { calls.push({ qq, message }); if (err) throw err; return receipt(); } };
  const cfg = { ownerQQ, capabilities: { todo: true }, reminders: { timeZone: 'Asia/Shanghai', tickMs: 15000, batchSize: 3, maxPending: 200, maxAttempts: 3, retryBackoffMs: [30000, 120000, 600000], lateGraceMs: 60000, dedupeWindowMs: 300000, sentRetentionDays: 7, errorRetentionDays: 30, ...reminders } };
  const svc = new ReminderService({ paths: { stateDir: dir, dataDir: dir }, getConfig: () => cfg, onebot, now: () => clock, logger: null });
  return { dir, svc, cfg, calls, now: () => clock, advance: (ms) => { clock += ms; }, setErr: (e) => { err = e; }, setReceipt: (fn) => { receipt = fn; },
    cleanup: () => { try { svc.close(); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} } };
}

export async function runReminderTests({ testCase, app, tmpRoot, srv }) {
  await testCase('Test146: 待办提醒 — 显式时区解析、owner-only 与重复提交去重', async () => {
    const base = Date.UTC(2026, 11, 16, 2, 0, 0); // 2026-12-16 10:00 Asia/Shanghai
    const p = parseReminderDueAt('明天 09:30', { nowMs: base, timeZone: 'Asia/Shanghai' });
    assert.equal(p.ok, true); assert.equal(formatReminderDueLabel(p.dueAt, 'Asia/Shanghai'), '2026-12-17 09:30'); assert.equal(p.dueAt, Date.UTC(2026, 11, 17, 1, 30));
    assert.equal(parseReminderDueAt('30分钟后', { nowMs: base, timeZone: 'Asia/Shanghai' }).dueAt, base + 30 * 60000);
    assert.equal(parseReminderDueAt('2026-12-17 09:30', { nowMs: base, timeZone: 'Asia/Shanghai' }).dueAt, p.dueAt);
    assert.equal(parseReminderDueAt('2020-01-01 08:00', { nowMs: base, timeZone: 'Asia/Shanghai' }).ok, false);
    assert.equal(parseReminderDueAt('2999-01-01 00:00', { nowMs: base, timeZone: 'Asia/Shanghai' }).ok, false);
    assert.equal(parseReminderDueAt('改天再说吧', { nowMs: base, timeZone: 'Asia/Shanghai' }).ok, false);
    assert.equal(isOwnerReminderContext({ ...OWNER, autonomySelf: true }), false);
    assert.equal(isOwnerReminderContext({ ...OWNER, audience: 'group', conversationKey: 'group:123' }), false);
    const w = makeEnv(tmpRoot);
    try {
      assert.throws(() => w.svc.create({ text: '群提醒', dueAt: '30分钟后' }, { ...OWNER, audience: 'group', conversationKey: 'group:123' }), (e) => e.code === 'reminder_owner_only');
      const a = w.svc.create({ text: '交电费', dueAt: '30分钟后' }, OWNER);
      assert.equal(a.status, 'pending'); assert.equal(a.text, '交电费'); assert.equal(a.dueAt, w.now() + 30 * 60000); assert.equal(a.dueLabel.length > 0, true);
      const dup = w.svc.create({ text: '交电费', dueAt: '30分钟后' }, OWNER); assert.equal(dup.id, a.id); assert.equal(dup.deduped, true);
      assert.equal(w.svc.list({}, OWNER).count, 1);
      assert.throws(() => w.svc.create({ text: ' ', dueAt: '30分钟后' }, OWNER), (e) => e.code === 'invalid_reminder_text');
      assert.throws(() => w.svc.create({ text: 'x'.repeat(301), dueAt: '30分钟后' }, OWNER), (e) => e.code === 'invalid_reminder_text');
    } finally { w.cleanup(); }
  });

  await testCase('Test147: 待办提醒 — 原子领取、私聊送达、message_id 回执、不重复发送与取消/改期', async () => {
    const w = makeEnv(tmpRoot);
    try {
      const a = w.svc.create({ text: '喝水', dueAt: '1分钟后' }, OWNER);
      assert.equal((await w.svc.tick()).claimed, 0);
      w.advance(60000); const r = await w.svc.tick(); assert.equal(r.claimed, 1); assert.equal(r.sent, 1);
      assert.equal(w.calls.length, 1); assert.equal(w.calls[0].qq, '900000004'); assert.equal(w.calls[0].message, '提醒：喝水');
      let row = w.svc.store.get(a.id); assert.equal(row.status, 'sent'); assert.equal(row.messageId, 'mid-1'); assert.equal(row.sentAt, w.now()); assert.ok(row.attempts === 1);
      const again = await w.svc.tick(); assert.equal(again.claimed, 0); assert.equal(w.calls.length, 1);
      const b = w.svc.create({ text: '改期后', dueAt: '10分钟后' }, OWNER);
      w.svc.reschedule(b.id, { dueAt: '20分钟后' }, OWNER); row = w.svc.store.get(b.id); assert.equal(row.status, 'pending'); assert.equal(row.dueAt, w.now() + 20 * 60000);
      w.svc.cancel(b.id, OWNER); row = w.svc.store.get(b.id); assert.equal(row.status, 'cancelled');
      const c = w.svc.create({ text: '不要发', dueAt: '1分钟后' }, OWNER); w.advance(60000); w.svc.cancel(c.id, OWNER); const t = await w.svc.tick(); assert.equal(t.claimed, 0); assert.equal(w.calls.length, 1);
      assert.equal(w.svc.list({ includeDone: false }, OWNER).items.some((x) => x.id === c.id), false);
    } finally { w.cleanup(); }
  });

  await testCase('Test148: 待办提醒 — 明确失败退避最多3次、超时/无回执 unknown 不自动重发、主人手动重发', async () => {
    const w = makeEnv(tmpRoot);
    try {
      const a = w.svc.create({ text: '需要重试', dueAt: '1分钟后' }, OWNER); w.advance(60000); w.setErr(new Error('OneBot 发送失败 retcode=1400'));
      let r = await w.svc.tick(); assert.equal(r.retried, 1); let row = w.svc.store.get(a.id); assert.equal(row.status, 'pending'); assert.equal(row.attempts, 1); assert.equal(row.nextAttemptAt, w.now() + 30000);
      r = await w.svc.tick(); assert.equal(r.claimed, 0); w.advance(30000); w.setErr(new Error('OneBot 发送失败 retcode=1400')); r = await w.svc.tick(); assert.equal(r.retried, 1); row = w.svc.store.get(a.id); assert.equal(row.status, 'pending'); assert.equal(row.attempts, 2); assert.equal(row.nextAttemptAt, w.now() + 120000);
      w.advance(120000); r = await w.svc.tick(); assert.equal(r.failed, 1); row = w.svc.store.get(a.id); assert.equal(row.status, 'failed'); assert.equal(row.attempts, 3);
      r = await w.svc.tick(); assert.equal(r.claimed, 0);
      w.setErr(null); w.svc.manualRetry(a.id, OWNER); assert.equal(w.svc.store.get(a.id).status, 'pending'); r = await w.svc.tick(); assert.equal(r.sent, 1); assert.equal(w.svc.store.get(a.id).status, 'sent');
      const b = w.svc.create({ text: '结果未知', dueAt: '1分钟后' }, OWNER); w.advance(60000); const te = new Error('请求超时'); te.name = 'TimeoutError'; w.setErr(te);
      r = await w.svc.tick(); assert.equal(r.unknown, 1); row = w.svc.store.get(b.id); assert.equal(row.status, 'unknown'); assert.equal(row.nextAttemptAt, null);
      w.advance(10 * 60000); w.setErr(null); r = await w.svc.tick(); assert.equal(r.claimed, 0); assert.equal(w.svc.store.get(b.id).status, 'unknown');
      const c = w.svc.create({ text: '无回执', dueAt: '1分钟后' }, OWNER); w.advance(60000); w.setErr(null); w.setReceipt(() => ({})); r = await w.svc.tick(); assert.equal(r.unknown, 1); assert.equal(w.svc.store.get(c.id).status, 'unknown');
      w.svc.manualRetry(c.id, OWNER); w.setReceipt(() => ({ message_id: 'manual-1' })); r = await w.svc.tick(); assert.equal(r.sent, 1); assert.equal(w.svc.store.get(c.id).messageId, 'manual-1');
    } finally { w.cleanup(); }
  });

  await testCase('Test149: 待办提醒 — 迟到补发标记、崩溃 sending→unknown 恢复不自动重发', async () => {
    const w = makeEnv(tmpRoot);
    try {
      const a = w.svc.create({ text: '迟到也要发', dueAt: '1分钟后' }, OWNER); w.advance(180000); const r = await w.svc.tick(); assert.equal(r.sent, 1); assert.ok(w.calls[0].message.startsWith('补发，原定 '), '迟到消息需带补发说明'); assert.ok(w.calls[0].message.includes('迟到也要发')); assert.equal(w.svc.store.get(a.id).status, 'sent');
      const b = w.svc.create({ text: '崩溃情况', dueAt: '1分钟后' }, OWNER); w.advance(60000); const claimed = w.svc.store.claimDue(w.now(), 1); assert.equal(claimed.length, 1); assert.equal(claimed[0].id, b.id); assert.equal(claimed[0].status, 'sending');
      const dir = w.dir; w.svc.close();
      const svc2 = new ReminderService({ paths: { stateDir: dir, dataDir: dir }, getConfig: () => w.cfg, onebot: w.svc.onebot, now: () => w.now(), logger: null });
      try { assert.equal(svc2.recoveredOnStart, 1); const rec = svc2.store.get(b.id); assert.equal(rec.status, 'unknown'); const t = await svc2.tick(); assert.equal(t.claimed, 0); assert.equal(w.calls.filter((x) => String(x.message).includes('崩溃情况')).length, 0); } finally { svc2.close(); }
    } finally { try { w.cleanup(); } catch {} }
  });

  await testCase('Test150: 待办提醒 — 旧 todos 迁移幂等、数字 dueAt、状态映射、非主人目标不投递、原文件不变', async () => {
    const w = makeEnv(tmpRoot); const file = path.join(w.dir, 'todos.json'); const ownerKey = 'private:900000004'; const now = w.now();
    const items = [
      { id: 'old1', text: '旧的数字时间', dueAt: now + 3600000, createdAt: now - 1000, status: 'pending', key: ownerKey },
      { id: 'old2', text: '旧已完成', dueAt: now - 100000, createdAt: now - 2000, status: 'done', key: ownerKey, doneAt: now - 50000 },
      { id: 'old3', text: '旧取消', dueAt: now + 100000, createdAt: now - 3000, status: 'cancelled', key: ownerKey },
      { id: 'old4', text: '旧叫醒未确认', dueAt: now + 100000, createdAt: now - 4000, status: 'reminded', key: ownerKey },
      { id: 'old5', text: '别人目标', dueAt: now + 100000, createdAt: now - 5000, status: 'pending', key: 'private:999999999' },
      { id: 'bad1', text: '坏时间', dueAt: 'not-date', status: 'pending', key: ownerKey },
    ];
    try {
      fs.writeFileSync(file, JSON.stringify({ version: 1, items }, null, 2), 'utf8'); const before = fs.readFileSync(file, 'utf8');
      let r = w.svc.importLegacyTodos({ dryRun: true }); assert.equal(r.imported, 5); assert.equal(w.svc.store.list({ includeDone: true }).length, 0);
      r = w.svc.importLegacyTodos(); assert.equal(r.total, 6); assert.equal(r.imported, 5); assert.equal(r.skipped, 1); assert.equal(r.needsReview, 1); assert.equal(r.byStatus.pending, 1); assert.equal(r.byStatus.done, 1); assert.equal(r.byStatus.cancelled, 1); assert.equal(r.byStatus.unknown, 1); assert.equal(r.byStatus.needs_review, 1);
      assert.equal(fs.readFileSync(file, 'utf8'), before, '原 todos.json 不应被修改');
      const r2 = w.svc.importLegacyTodos(); assert.equal(r2.imported, 0); assert.equal(r2.existing, 5); assert.equal(w.svc.store.list({ includeDone: true }).length, 5);
      const moved = w.svc.store.getByLegacyId('old1'); assert.equal(moved.dueAt, now + 3600000); assert.equal(moved.status, 'pending'); assert.equal(moved.TimeZone ?? moved.timeZone, 'Asia/Shanghai');
      const review = w.svc.store.getByLegacyId('old5'); assert.equal(review.status, 'needs_review'); const tick = await w.svc.tick(now + 7200000); assert.equal(w.calls.some((c) => c.message.includes('别人目标')), false);
    } finally { w.cleanup(); }
  });

  await testCase('Test151: 待办提醒 — 注册表/控制台 API 权限与工具 owner-only，不进入 frequent', async () => {
    assert.equal(app.registry.isToolEnabled('reminder'), true);
    assert.equal(app.registry.frequentToolNames().includes('reminder'), false);
    const tool = await app.registry.execute('reminder', { action: 'list' }, { isOwner: true, trusted: true, conversationKey: 'private:900000004' });
    assert.equal(tool.ok, true); assert.ok(Array.isArray(tool.items));
    const blocked = await app.registry.execute('reminder', { action: 'list' }, { isOwner: false, trusted: false, audience: 'group', conversationKey: 'group:1' });
    assert.equal(blocked.ok, false); assert.equal(blocked.code, 'reminder_owner_only');
    const unauth = await fetch(srv.url + '/api/reminders'); assert.equal(unauth.status, 401);
    const login = await fetch(srv.url + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: srv.auth.passphrase }) });
    assert.equal(login.status, 200); const cookie = String(login.headers.get('set-cookie') || '').split(';')[0]; assert.ok(cookie);
    const stateRes = await fetch(srv.url + '/api/reminders', { headers: { cookie } }); assert.equal(stateRes.status, 200); const st = await stateRes.json(); assert.equal(st.ok, true); assert.ok(Array.isArray(st.items));
    const denied = await fetch(srv.url + '/api/reminders', { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' }, body: JSON.stringify({ action: 'create', text: 'x', dueAt: '30分钟后' }) });
    assert.equal(denied.status, 403);
  });
}
