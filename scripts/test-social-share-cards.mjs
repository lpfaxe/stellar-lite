import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SocialShareCardStore, buildShareCardHook, SHARE_CARD_FILE } from '../core/life/share-cards.js';
import { LifeService } from '../core/life/service.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log('[PASS] ' + name);
}

const HOUR = 3600_000;
const BASE = new Date('2026-12-23T14:00:00+08:00').getTime();

test('buildShareCardHook truncates to <=60 chars and strips markdown/urls', () => {
  const hook = buildShareCardHook({
    title: '# 月相观察',
    body: '# 标题\n\n这是第一段关于月亮和大气折射的非常非常长长长长长长长长长长长长长长长长长长长长的观察笔记 https://example.com/a',
  });
  assert.ok(hook.length <= 60);
  assert.doesNotMatch(hook, /https?:\/\//);
  assert.match(hook, /月相观察/);
});

test('shareCards switch off in LifeService never writes social-share-cards.json', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-sc-off-'));
  try {
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const cfg = { characterId: 'vela', autonomy: { social: { shareCards: false } } };
    const life = new LifeService({ paths: { stateDir }, getConfig: () => cfg, now: () => BASE });
    const item = life.change({ action: 'interest', title: '测试项目', question: 'q', nextStep: 'n' });
    life.noteTurn({
      ok: true,
      autonomySelf: true,
      sessionKey: 'autonomy:free',
      autonomyTurnId: 't-off-1',
      projectId: item.id,
      hostReceipts: [{
        receiptId: 'rcpt-1',
        roleId: 'vela',
        runId: 't-off-1',
        projectId: item.id,
        tool: 'notes',
        action: 'save',
        resourceKind: 'document',
        resourceId: 'notes:cn-20261223-120000-abcd',
        afterHash: 'a'.repeat(64),
        sourceRefs: ['https://example.org/p'],
        status: 'ok',
        persisted: true,
        at: BASE,
      }],
    });
    assert.equal(fs.existsSync(path.join(stateDir, SHARE_CARD_FILE)), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dedupe by noteId, TTL 72h expiry, and max 20 cap', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-sc-ops-'));
  try {
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const store = new SocialShareCardStore({ stateDir, now: () => BASE });

    const c1 = store.add({ projectId: 'p1', noteId: 'cn-dup-1', title: '第一篇', body: '内容一', at: BASE });
    assert.equal(c1.created, true);
    const c1Dup = store.add({ projectId: 'p1', noteId: 'cn-dup-1', title: '第一篇改', body: '内容二', at: BASE + 1000 });
    assert.equal(c1Dup.created, false);
    assert.equal(c1Dup.reason, 'duplicate_note');
    assert.equal(store.listAll({ now: BASE + 2000 }).length, 1);

    // Expire after 72h
    assert.equal(store.listUnused({ now: BASE + 73 * HOUR }).length, 0);
    const cAfter = store.add({ projectId: 'p1', noteId: 'cn-dup-1', title: '过期后重建', body: '新内容', at: BASE + 73 * HOUR });
    assert.equal(cAfter.created, true);

    // Cap at 20
    const t0 = BASE + 100 * HOUR;
    for (let i = 0; i < 25; i += 1) {
      store.add({ projectId: 'p2', noteId: 'cn-cap-' + i, title: '笔记' + i, body: '内容' + i, at: t0 + i * 1000 });
    }
    const all = store.listAll({ now: t0 + 30_000 });
    assert.equal(all.length, 20);
    assert.equal(all[0].noteId, 'cn-cap-24');
    assert.equal(all[all.length - 1].noteId, 'cn-cap-5');

    // markUsed
    const marked = store.markUsed(all[0].id, { now: t0 + 31_000 });
    assert.equal(marked.changed, true);
    assert.equal(store.get(all[0].id, { now: t0 + 31_000 }).used, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('shareCards switch on in LifeService creates card from accepted completion_verified event', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-sc-life-'));
  try {
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const notesStore = { read: ({ id }) => ({ id, title: '潮汐笔记', body: '今天弄清了大小潮和朔望的关系，原来如此！' }) };
    const cfg = { characterId: 'vela', autonomy: { social: { shareCards: true } } };
    const life = new LifeService({ paths: { stateDir }, getConfig: () => cfg, notesStore, now: () => BASE });
    const noteId = 'cn-20261223-120001-tidx';
    const item = life.change({ action: 'interest', title: '潮汐完成', question: '为什么有大潮', nextStep: '核验结论', doneWhen: '有一份笔记' });
    life.mutate((d) => {
      const p = d.interests.find((x) => x.id === item.id);
      p.completionVerified = true;
      p.doneWhenMet = true;
      p.evidenceRefs = ['ev_' + '1'.repeat(24)];
    });
    const doneTurn = life.noteTurn({
      ok: true,
      autonomySelf: true,
      sessionKey: 'autonomy:free',
      autonomyTurnId: 't-done-1',
      projectId: item.id,
      hostReceipts: [
        {
          receiptId: 'rcpt-doc', roleId: 'vela', runId: 't-done-1', projectId: item.id,
          tool: 'notes', action: 'save', resourceKind: 'document', resourceId: 'notes:' + noteId,
          afterHash: 'd'.repeat(64), sourceRefs: ['https://example.org/t'], status: 'ok', persisted: true, at: BASE,
        },
        {
          receiptId: 'rcpt-dec', roleId: 'vela', runId: 't-done-1', projectId: item.id,
          tool: 'life', action: 'interest', resourceKind: 'decision', resourceId: item.id,
          afterHash: 'host-state:completed:1', status: 'ok', persisted: true,
          decision: 'complete', doneWhenMet: true, at: BASE,
        },
      ],
    });
    assert.ok(doneTurn?.driveEvents?.includes('completion_verified'));
    const cards = life.shareCards.listUnused({ now: BASE + 1000 });
    assert.equal(cards.length, 1);
    assert.equal(cards[0].noteId, noteId);
    assert.equal(cards[0].title, '潮汐笔记');
    assert.match(cards[0].hook, /潮汐笔记/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\nsocial-share-cards tests: ${passed} passed`);
