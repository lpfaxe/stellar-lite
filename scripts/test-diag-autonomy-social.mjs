import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { InitiativeStore } from '../core/initiative/store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'diag-autonomy-social.mjs');

function test(name, fn) {
  try {
    fn();
    console.log('[PASS] ' + name);
  } catch (err) {
    console.error('[FAIL] ' + name + ': ' + (err?.stack || err?.message || err));
    process.exitCode = 1;
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-diag-social-'));
try {
  const home = path.join(tmp, 'fake-vela');
  const stateDir = path.join(home, 'state');
  const logsDir = path.join(home, 'logs');
  const initDir = path.join(home, 'initiative');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(initDir, { recursive: true });

  const now = Date.now();
  const ownerQQ = '123456789';
  const registryPath = path.join(tmp, 'registry.json');
  fs.writeFileSync(registryPath, JSON.stringify({
    version: 1,
    instances: [{ id: 'vela', name: 'Vela', home, port: 3499, qqUin: '987654321', autostart: false }],
  }));

  const cfgPath = path.join(home, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    characterId: 'vela',
    selfName: 'Vela',
    ownerQQ,
    model: { apiKey: 'sk-fixture-only-synthetic-redaction-0-0000000000' },
    autonomy: { enabled: false, mode: 'free', dryRun: true, maxTotalPerDay: 5, minConfidence: 0.6, minGapMinutes: 120, social:{seedMode:'on',minNeed:40,maxSeedsPerDay:3} },
    coordinator: { enabled: true, exploreWhenIdle: 'off', dryRun: true },
    friend: { enabled: false, maxSharesPerDay: 1, maxTotalProactiveMessagesPerDay: 2, noReplyCooldownHours: 36 },
  }));

  const longThought = '今天没什么想说的'.repeat(20) + ' owner=' + ownerQQ + ' https://example.com/secret?t=1 sk-ABCDEFGHIJKL';
  fs.writeFileSync(path.join(stateDir, 'autonomy.json'), JSON.stringify({
    version: 1,
    day: '2026-12-23',
    counts: {},
    total: 1,
    idleStreak: 2,
    history: [
      { at: new Date(now - 3600_000).toISOString(), targetKey: 'private:' + ownerQQ, status: 'no_action', thought: longThought, reason: 'model' },
      { at: new Date(now - 7200_000).toISOString(), targetKey: 'private:' + ownerQQ, status: 'enqueued', thought: 'hi', reason: 'queued' },
      { at: new Date(now - 7200_001).toISOString(), targetKey: 'private:' + ownerQQ, status: 'social_seed_shadow', thought: 'historical', reason: 'historical' },
      { at: new Date(now - 10 * 86400_000).toISOString(), targetKey: 'autonomy:free', status: 'free_turn', thought: 'old', reason: 'old' },
    ],
  }));

  fs.writeFileSync(path.join(stateDir, 'autonomy-decisions.json'), JSON.stringify({
    version: 1,
    role: 'vela',
    entries: [
      { at: now - 1800_000, count: 4, role: 'vela', decision: 'skip', reason: 'explore_disabled', mode: 'free', trigger: 'timer' },
      { at: now - 5400_000, count: 2, role: 'vela', decision: 'wait', reason: 'quiet_hours', mode: 'free', trigger: 'timer' },
      { at: now - 7200_001, count: 1, role:'vela', decision:'social_seed_shadow', reason:'historical', mode:'free', trigger:'timer' },
    ],
  }));

  fs.writeFileSync(path.join(stateDir, 'activity-telemetry.json'), JSON.stringify({
    version: 1,
    role: 'vela',
    days: { [new Date(now).toLocaleDateString('en-CA')]: { quietSkips: 3, budgetSkips: 1 } },
    turns: {},
  }));

  fs.writeFileSync(path.join(stateDir, 'life.json'), JSON.stringify({
    version: 2,
    drives: { ruleVersion: 1, dimensions: { 社交: { value: 28, baseline: 20, updatedAt: now, ruleVersion: 1 } }, eventIndex: {}, nextEventSeq: 1 },
    driveEventLog: [{ at: now - 3600_000, type: 'recent_explicit_positive_interaction', dimension: '社交', delta: 8 }],
  }));

  fs.writeFileSync(path.join(stateDir, 'social-v2.json'), JSON.stringify({
    version: 1,
    conversations: {
      ['private:' + ownerQQ]: {
        lastIncomingAt: now - 6 * 3600_000,
        lastAiReplyAt: now - 2 * 3600_000,
        recentMessages: [
          { at: now - 6 * 3600_000, isSelf: false, text: 'SECRET_USER_BODY_SHOULD_NOT_LEAK' },
          { at: now - 2 * 3600_000, isSelf: true, text: 'SECRET_AI_BODY' },
        ],
      },
    },
  }));

  fs.writeFileSync(path.join(logsDir, 'autonomy.jsonl'), [
    JSON.stringify({ ts: new Date(now - 600_000).toISOString(), event: 'free_turn' }),
    JSON.stringify({ ts: new Date(now - 300_000).toISOString(), event: 'no_action' }),
  ].join('\n') + '\n');

  const initStore = new InitiativeStore({ filePath: path.join(initDir, 'initiative.db'), now: () => now });
  const src = initStore.addSource({ url: 'https://example.com/feed.xml', name: 'TestFeed' }, now - 5 * 3600_000);
  const ins = initStore.insertCandidate({
    sourceId: src.sourceId, title: 'T', url: 'https://example.com/a',
    canonicalUrl: 'https://example.com/a', fingerprint: 'fp1', fetchedAt: now - 4 * 3600_000,
  }, now - 4 * 3600_000);
  initStore.ownerDecide(ins.candidateId, 'keep', now - 4 * 3600_000);
  const resv = initStore.reserveFriendDelivery({ candidateId: ins.candidateId, now: now - 3 * 3600_000, dayStart: now - 86400_000, dayEnd: now + 86400_000 });
  initStore.beginFriendDelivery(resv.delivery.deliveryId, now - 3 * 3600_000);
  initStore.confirmFriendDelivery(resv.delivery.deliveryId, { finishedAt: now - 3 * 3600_000, messageId: 'm1' });
  initStore.close();

  const snapshotBefore = {};
  for (const rel of ['config.json', 'state/autonomy.json', 'state/autonomy-decisions.json', 'state/life.json', 'state/social-v2.json']) {
    snapshotBefore[rel] = fs.readFileSync(path.join(home, rel), 'utf8');
  }

  test('runs text report with counts, red flags, redaction and read-only safety', () => {
    const out = execFileSync(process.execPath, ['--no-warnings', SCRIPT, '--instance', 'vela', '--days', '7', '--registry', registryPath], { encoding: 'utf8' });
    assert.match(out, /\[RED FLAG\]/);
    assert.match(out, /seedMode=off \(retired; configured=on\)/);
    assert.match(out, /explore_disabled: 4/);
    assert.match(out, /quiet_hours: 2/);
    assert.match(out, /quiet_hours=3, budget=1/);
    assert.match(out, /社交驱力当前值: 28/);
    assert.match(out, /近 7 天事件数: 1/);
    assert.match(out, /confirmed=1/);
    assert.match(out, /冷却中/);
    assert.doesNotMatch(out, /sk-SUPERSECRET/);
    assert.doesNotMatch(out, /sk-ABCDEFGHIJKL/);
    assert.doesNotMatch(out, /123456789/);
    assert.doesNotMatch(out, /SECRET_USER_BODY/);
    assert.doesNotMatch(out, /SECRET_AI_BODY/);
    assert.doesNotMatch(out, /example\.com\/secret/);
  });

  test('runs json report with thought truncated <=80 chars and exact counts', () => {
    const raw = execFileSync(process.execPath, ['--no-warnings', SCRIPT, '--instance', 'vela', '--days', '7', '--registry', registryPath, '--json'], { encoding: 'utf8' });
    const data = JSON.parse(raw);
    assert.equal(data.ok, true);
    assert.equal(data.autonomyStore.totalInWindow, 3); // 10d old excluded
    assert.equal(data.modes.autonomy.social.seedMode,'off');
    assert.equal(data.modes.autonomy.social.configuredSeedMode,'on');
    assert.equal(data.modes.autonomy.social.seedRetired,true);
    assert.equal(data.autonomyStore.seedsShadowCount,1,'mirrored historical shadow counted once');
    assert.deepEqual(data.autonomyStore.seedsShadowHistorical,{store:1,journal:1});
    assert.equal(data.autonomyJournal.totalInWindow, 7);
    assert.equal(data.telemetrySkips.quiet_hours, 3);
    assert.equal(data.telemetrySkips.budget, 1);
    assert.equal(data.socialDrive.value, 28);
    assert.equal(data.socialDrive.eventsInWindow, 1);
    assert.equal(data.ownerTiming.noReplyCooldownActive, true);
    assert.equal(data.ownerTiming.replyBaseline.proactiveCount, 2);
    assert.equal(data.ownerTiming.replyBaseline.ownerReplied6h, 0);
    assert.equal(data.recentNoActionThoughts.length, 1);
    assert.ok(data.recentNoActionThoughts[0].thought.length <= 80);
    assert.ok(data.redFlags.length >= 1);
  });

  test('does not mutate any data file', () => {
    for (const [rel, before] of Object.entries(snapshotBefore)) {
      assert.equal(fs.readFileSync(path.join(home, rel), 'utf8'), before, 'mutated ' + rel);
    }
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
