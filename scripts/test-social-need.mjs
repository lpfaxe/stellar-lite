import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeSocialNeed, normalizeSocialConfig, DEFAULT_SOCIAL_CONFIG } from '../core/life/social-need.js';
import { normalizeAutonomyConfig, AutonomyStore } from '../core/autonomy/store.js';
import { AutonomyEngine } from '../core/autonomy/engine.js';
import { buildAutonomySummary } from '../core/autonomy/summary.js';
import { LifeService } from '../core/life/service.js';
import { MindEngine } from '../core/mind/engine.js';
import { handleLifeRoutes } from '../console/routes/life.js';
import { DRIVE_KEYS, DRIVE_BASELINES } from '../core/life/drives.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log('[PASS] ' + name);
}

const HOUR = 3600_000;
const BASE_NOW = new Date('2026-12-23T14:00:00+08:00').getTime();

await test('DRIVE_KEYS and DRIVE_BASELINES remain untouched', () => {
  assert.deepEqual([...DRIVE_KEYS], ['好奇', '探索', '求知', '创作', '表达', '完成', '整理', '社交']);
  assert.equal(DRIVE_BASELINES['社交'], 20);
});

await test('computeSocialNeed boundary values (h=0, h0, 10h, 20h, 48h, no record)', () => {
  assert.equal(computeSocialNeed({ now: BASE_NOW, lastOwnerInteractionAt: BASE_NOW }).value, 0);
  assert.equal(computeSocialNeed({ now: BASE_NOW, lastOwnerInteractionAt: BASE_NOW }).hoursSince, 0);
  assert.equal(computeSocialNeed({ now: BASE_NOW, lastOwnerInteractionAt: BASE_NOW - 2 * HOUR }).value, 0);
  assert.equal(computeSocialNeed({ now: BASE_NOW, lastOwnerInteractionAt: BASE_NOW - 10 * HOUR }).value, 63);
  assert.equal(computeSocialNeed({ now: BASE_NOW, lastOwnerInteractionAt: BASE_NOW - 20 * HOUR }).value, 89);
  const h48 = computeSocialNeed({ now: BASE_NOW, lastOwnerInteractionAt: BASE_NOW - 48 * HOUR });
  assert.equal(h48.value, 100);
  assert.equal(h48.suppressed, false);

  const noRec = computeSocialNeed({ now: BASE_NOW, lastOwnerInteractionAt: 0 });
  assert.equal(noRec.hoursSince, 24);
  assert.equal(noRec.value, Math.round(100 * (1 - Math.exp(-(24 - 2) / 8))));
  assert.equal(noRec.reason, 'no_record_default_24h');
});

await test('computeSocialNeed suppressed caps value at 30 during backoff window', () => {
  const sup = computeSocialNeed({
    now: BASE_NOW,
    lastOwnerInteractionAt: BASE_NOW - 48 * HOUR,
    lastProactiveAt: BASE_NOW - 3 * HOUR,
    lastProactiveReplied: false,
    noReplyBackoffHours: 6,
  });
  assert.equal(sup.suppressed, true);
  assert.equal(sup.value, 30);
  assert.equal(sup.reason, 'no_reply_suppressed');

  const expired = computeSocialNeed({
    now: BASE_NOW,
    lastOwnerInteractionAt: BASE_NOW - 48 * HOUR,
    lastProactiveAt: BASE_NOW - 7 * HOUR,
    lastProactiveReplied: false,
    noReplyBackoffHours: 6,
  });
  assert.equal(expired.suppressed, false);
  assert.equal(expired.value, 100);

  const replied = computeSocialNeed({
    now: BASE_NOW,
    lastOwnerInteractionAt: BASE_NOW - 48 * HOUR,
    lastProactiveAt: BASE_NOW - 1 * HOUR,
    lastProactiveReplied: true,
    noReplyBackoffHours: 6,
  });
  assert.equal(replied.suppressed, false);
  assert.equal(replied.value, 100);
});

await test('quiet hours do not affect computeSocialNeed value', () => {
  const quietNow = new Date('2026-12-23T02:00:00+08:00').getTime();
  const r = computeSocialNeed({ now: quietNow, lastOwnerInteractionAt: quietNow - 10 * HOUR });
  assert.equal(r.value, 63);
  assert.equal(r.suppressed, false);
});

await test('normalizeAutonomyConfig clamps social h0 (0..24) and tau (1..72)', () => {
  const def = normalizeAutonomyConfig({});
  assert.deepEqual(def.social, DEFAULT_SOCIAL_CONFIG);
  assert.equal(def.social.needEnabled, false);
  assert.equal(def.social.seedMode, 'off');
  assert.equal(def.social.seedRetired, true);
  assert.equal(def.social.shareCards, false);

  const low = normalizeSocialConfig({ needH0Hours: -5, needTauHours: 0, minNeed: -10, maxSeedsPerDay: -2, seedMode: 'bogus' });
  assert.equal(low.needH0Hours, 0);
  assert.equal(low.needTauHours, 1);
  assert.equal(low.minNeed, 0);
  assert.equal(low.maxSeedsPerDay, 0);
  assert.equal(low.seedMode, 'off');

  const high = normalizeSocialConfig({ needH0Hours: 99, needTauHours: 200, minNeed: 500, maxSeedsPerDay: 99, seedMode: 'shadow', needEnabled: true, shareCards: true });
  assert.equal(high.needH0Hours, 24);
  assert.equal(high.needTauHours, 72);
  assert.equal(high.minNeed, 100);
  assert.equal(high.maxSeedsPerDay, 20);
  assert.equal(high.seedMode, 'off');
  assert.equal(high.seedRetired, true);
  assert.equal(high.needEnabled, true);
  assert.equal(high.shareCards, true);
});

await test('life.snapshot and mind.status omit socialNeed when disabled and include it when enabled', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-social-need-'));
  try {
    const paths = { stateDir: path.join(tmp, 'state'), logsDir: path.join(tmp, 'logs'), dataDir: tmp };
    fs.mkdirSync(paths.stateDir, { recursive: true });
    let cfg = { characterId: 'vela', selfName: 'Vela', ownerQQ: '11111', autonomy: { social: { needEnabled: false } } };
    const life = new LifeService({ paths, getConfig: () => cfg, now: () => BASE_NOW });
    const mind = new MindEngine({ paths, getConfig: () => cfg, now: () => BASE_NOW });
    const fakeNeed = { value: 63, hoursSince: 10, suppressed: false, reason: 'missing_owner' };
    life.setSocialNeedProvider(() => fakeNeed);
    mind.setSocialNeedProvider(() => fakeNeed);

    const offLife = life.snapshot();
    const offMind = mind.status();
    assert.equal(Object.prototype.hasOwnProperty.call(offLife, 'socialNeed'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(offMind, 'socialNeed'), false);

    cfg = { ...cfg, autonomy: { social: { needEnabled: true } } };
    const onLife = life.snapshot();
    const onMind = mind.status();
    assert.deepEqual(onLife.socialNeed, fakeNeed);
    assert.deepEqual(onMind.socialNeed, fakeNeed);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('P5 summary social field returns zero counts without error and computes reply/positive rates', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-social-metrics-'));
  try {
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const emptyApp = {
      paths: { stateDir },
      getConfig: () => ({ characterId: 'vela', ownerQQ: '22222', autonomy: { enabled: false, social: { needEnabled: false } } }),
      autonomy: { store: new AutonomyStore({ stateDir }) },
    };
    const emptySummary = buildAutonomySummary(emptyApp, { now: BASE_NOW });
    assert.deepEqual(emptySummary.social.today, { proactiveSent: 0, seedsShadow: 0, seedsFiltered: {} });
    assert.deepEqual(emptySummary.social.last7d, { proactiveSent: 0, ownerReplied6h: 0, replyRate: 0, ownerPositive: 0, positiveRate: 0 });
    assert.equal(emptySummary.social.need, null);
    assert.equal(Object.prototype.hasOwnProperty.call(emptySummary, 'socialNeed'), false);

    // Route test for /api/autonomy/summary
    let statusCode = 0;
    let payload = null;
    const res = {
      writeHead(code) { statusCode = code; },
      end(body) { payload = JSON.parse(body); },
    };
    await handleLifeRoutes({ req: { method: 'GET' }, res, url: new URL('http://127.0.0.1/api/autonomy/summary'), app: emptyApp, auth: {} });
    assert.equal(statusCode, 200);
    assert.equal(payload.ok, true);
    assert.equal(payload.social.last7d.proactiveSent, 0);

    // Populated data test
    const store = new AutonomyStore({ stateDir });
    store.record({ targetKey: 'private:22222', status: 'enqueued', reason: 'social_seed', count: true, now: BASE_NOW - 10 * HOUR });
    store.record({ targetKey: 'private:22222', status: 'enqueued', reason: 'social_seed', count: true, now: BASE_NOW - 2 * HOUR });
    const socialStore = {
      data: {
        conversations: {
          'private:22222': {
            lastIncomingAt: BASE_NOW - 9 * HOUR,
            lastAiReplyAt: BASE_NOW - 10 * HOUR,
            recentMessages: [
              { at: BASE_NOW - 9 * HOUR, isSelf: false, text: '谢谢你，太开心啦，真棒！' },
            ],
          },
        },
      },
    };
    const popApp = {
      paths: { stateDir },
      socialStore,
      getConfig: () => ({ characterId: 'vela', ownerQQ: '22222', autonomy: { enabled: false, social: { needEnabled: true } }, friend: { noReplyBackoffHours: [6, 12, 24] } }),
      autonomy: { store },
    };
    const pop = buildAutonomySummary(popApp, { now: BASE_NOW });
    assert.equal(pop.social.last7d.proactiveSent, 2);
    assert.equal(pop.social.last7d.ownerReplied6h, 1);
    assert.equal(pop.social.last7d.replyRate, 0.5);
    assert.equal(pop.social.last7d.ownerPositive, 1);
    assert.equal(pop.social.last7d.positiveRate, 0.5);
    assert.equal(pop.social.noReply.mode, 'backoff');
    assert.equal(pop.social.noReply.streak, 1);
    assert.equal(pop.social.need.suppressed, true);
    assert.deepEqual(pop.socialNeed, pop.social.need);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('switches-all-off equivalence: legacy _tickFree and exploreWhenIdle do not invoke social path', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-social-off-eq-'));
  try {
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    let llmCalls = 0;
    const store = new AutonomyStore({ stateDir });
    const enqueued = [];
    const journalRows = [];
    const journal = { append: (r) => { journalRows.push(r); return r; }, get: () => null, list: () => journalRows };
    const cfg = {
      characterId: 'vela',
      ownerQQ: '33333',
      autonomy: { enabled: false, mode: 'free', dryRun: false, quietHours: ['23:30', '08:30'], social: { needEnabled: false, seedMode: 'off', shareCards: false } },
      coordinator: { enabled: true, exploreWhenIdle: 'on', dryRun: false },
    };
    const engine = new AutonomyEngine({
      paths: { stateDir },
      getConfig: () => cfg,
      store,
      journal,
      life: { freeCandidate: () => ({ available: false, reason: 'no_candidate' }) },
      eventBus: { isStopped: () => false, hasSessionWork: () => false, status: () => ({ activeSessions: [], pendingCount: 0 }), enqueue: (t) => enqueued.push(t) },
      llmClient: { chat: async () => { llmCalls += 1; return { message: { content: '{}' } }; } },
      usageLedger: { checkBudget: () => ({ allowed: true }) },
      now: () => BASE_NOW,
    });
    const resExplore = await engine.exploreWhenIdle({ trigger: 'timer', now: BASE_NOW });
    assert.equal(llmCalls, 0);
    assert.equal(enqueued.length, 0);
    assert.equal(resExplore.ok, false);
    assert.equal(resExplore.reason, 'no_candidate');
    assert.equal(resExplore.action, 'none');
    assert.equal(resExplore.mode, 'free');
    assert.equal(journalRows.length, 0);
    assert.equal(fs.existsSync(path.join(stateDir, 'social-seed-journal.jsonl')), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'social-share-cards.json')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\nsocial-need & metrics tests: ${passed} passed`);
