import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeNoReplyState, parseNoReplyBackoffHours } from '../core/initiative/no-reply.js';
import { computeSocialNeed } from '../core/life/social-need.js';
import { InitiativeStore } from '../core/initiative/store.js';
import { InitiativeCoordinator } from '../core/initiative/coordinator.js';
import { AutonomyStore } from '../core/autonomy/store.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log('[PASS] ' + name);
}

const HOUR = 3600_000;
const T0 = new Date('2026-12-23T09:00:00+08:00').getTime();
const OWNER = '999888777';

await test('unconfigured noReplyBackoffHours preserves exact 36h fixed cooldown', () => {
  assert.equal(parseNoReplyBackoffHours(undefined), null);
  assert.equal(parseNoReplyBackoffHours([]), null);
  assert.equal(parseNoReplyBackoffHours([-1, 'x']), null);

  const st = computeNoReplyState({
    now: T0 + 2 * HOUR,
    ownerIncomingAt: 0,
    friendDeliveries: [{ status: 'confirmed', finishedAt: T0 }],
    ownerQQ: OWNER,
    noReplyCooldownHours: 36,
    noReplyBackoffHours: null,
  });
  assert.equal(st.mode, 'fixed');
  assert.equal(st.hoursCurrent, 36);
  assert.equal(st.cooldownUntil, T0 + 36 * HOUR);
  assert.equal(st.active, true);
});

await test('graded backoff [6, 12, 24] steps up across shared friend + social_seed sends', () => {
  const s1 = computeNoReplyState({
    now: T0 + 1 * HOUR,
    ownerIncomingAt: 0,
    friendDeliveries: [{ status: 'confirmed', finishedAt: T0 }],
    autonomyHistory: [],
    ownerQQ: OWNER,
    noReplyBackoffHours: [6, 12, 24],
  });
  assert.equal(s1.streak, 1);
  assert.equal(s1.hoursCurrent, 6);
  assert.equal(s1.cooldownUntil, T0 + 6 * HOUR);

  // Second unanswered send comes from autonomy social_seed enqueue!
  const s2 = computeNoReplyState({
    now: T0 + 8 * HOUR,
    ownerIncomingAt: 0,
    friendDeliveries: [{ status: 'confirmed', finishedAt: T0 }],
    autonomyHistory: [{ at: new Date(T0 + 7 * HOUR).toISOString(), targetKey: 'private:' + OWNER, status: 'enqueued' }],
    ownerQQ: OWNER,
    noReplyBackoffHours: [6, 12, 24],
  });
  assert.equal(s2.streak, 2);
  assert.equal(s2.hoursCurrent, 12);
  assert.equal(s2.cooldownUntil, T0 + 19 * HOUR);

  // Third and fourth unanswered sends clamp to 24h
  const s3 = computeNoReplyState({
    now: T0 + 21 * HOUR,
    ownerIncomingAt: 0,
    friendDeliveries: [{ status: 'confirmed', finishedAt: T0 }],
    autonomyHistory: [
      { at: new Date(T0 + 7 * HOUR).toISOString(), targetKey: 'private:' + OWNER, status: 'enqueued' },
      { at: new Date(T0 + 20 * HOUR).toISOString(), targetKey: 'private:' + OWNER, status: 'enqueued' },
    ],
    ownerQQ: OWNER,
    noReplyBackoffHours: [6, 12, 24],
  });
  assert.equal(s3.streak, 3);
  assert.equal(s3.hoursCurrent, 24);
  assert.equal(s3.cooldownUntil, T0 + 44 * HOUR);

  const s4 = computeNoReplyState({
    now: T0 + 46 * HOUR,
    ownerIncomingAt: 0,
    friendDeliveries: [{ status: 'confirmed', finishedAt: T0 }],
    autonomyHistory: [
      { at: new Date(T0 + 7 * HOUR).toISOString(), targetKey: 'private:' + OWNER, status: 'enqueued' },
      { at: new Date(T0 + 20 * HOUR).toISOString(), targetKey: 'private:' + OWNER, status: 'enqueued' },
      { at: new Date(T0 + 45 * HOUR).toISOString(), targetKey: 'private:' + OWNER, status: 'enqueued' },
    ],
    ownerQQ: OWNER,
    noReplyBackoffHours: [6, 12, 24],
  });
  assert.equal(s4.streak, 4);
  assert.equal(s4.hoursCurrent, 24);
  assert.equal(s4.cooldownUntil, T0 + 69 * HOUR);
});

await test('late reply resets streak and clears cooldown; matches P1 socialNeed suppressed', () => {
  const afterLateReply = computeNoReplyState({
    now: T0 + 50 * HOUR,
    ownerIncomingAt: T0 + 49 * HOUR, // late reply after 3 unanswered
    friendDeliveries: [{ status: 'confirmed', finishedAt: T0 }],
    autonomyHistory: [
      { at: new Date(T0 + 7 * HOUR).toISOString(), targetKey: 'private:' + OWNER, status: 'enqueued' },
      { at: new Date(T0 + 20 * HOUR).toISOString(), targetKey: 'private:' + OWNER, status: 'enqueued' },
    ],
    ownerQQ: OWNER,
    noReplyBackoffHours: [6, 12, 24],
  });
  assert.equal(afterLateReply.streak, 0);
  assert.equal(afterLateReply.hoursCurrent, 6);
  assert.equal(afterLateReply.cooldownUntil, 0);
  assert.equal(afterLateReply.lastProactiveReplied, true);

  const needAfter = computeSocialNeed({
    now: T0 + 50 * HOUR,
    lastOwnerInteractionAt: T0 + 49 * HOUR,
    lastProactiveAt: afterLateReply.lastProactiveAt,
    lastProactiveReplied: afterLateReply.lastProactiveReplied,
    noReplyBackoffHours: afterLateReply.hoursCurrent,
  });
  assert.equal(needAfter.suppressed, false);

  // During 2nd-tier 12h cooldown, socialNeed.suppressed is true
  const midBackoff = computeNoReplyState({
    now: T0 + 15 * HOUR,
    ownerIncomingAt: 0,
    friendDeliveries: [{ status: 'confirmed', finishedAt: T0 }],
    autonomyHistory: [{ at: new Date(T0 + 7 * HOUR).toISOString(), targetKey: 'private:' + OWNER, status: 'enqueued' }],
    ownerQQ: OWNER,
    noReplyBackoffHours: [6, 12, 24],
  });
  const needSuppressed = computeSocialNeed({
    now: T0 + 15 * HOUR,
    lastOwnerInteractionAt: T0 - 20 * HOUR,
    lastProactiveAt: midBackoff.lastProactiveAt,
    lastProactiveReplied: midBackoff.lastProactiveReplied,
    noReplyBackoffHours: midBackoff.hoursCurrent,
  });
  assert.equal(midBackoff.active, true);
  assert.equal(needSuppressed.suppressed, true);
  assert.equal(needSuppressed.value, 30);
});

await test('InitiativeCoordinator status shares autonomyStore owner enqueues and honors backoff tiers', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-noreply-coord-'));
  try {
    const store = new InitiativeStore({ filePath: path.join(tmp, 'init.db'), now: () => T0 });
    const autonomyStore = new AutonomyStore({ stateDir: path.join(tmp, 'state') });
    autonomyStore.record({ targetKey: 'private:' + OWNER, status: 'enqueued', reason: 'social_seed', count: true, now: T0 });
    const coord = new InitiativeCoordinator({
      store,
      autonomyStore,
      socialStore: { data: { conversations: { ['private:' + OWNER]: { lastIncomingAt: 0 } } } },
      getConfig: () => ({ ownerQQ: OWNER, friend: { enabled: true, noReplyCooldownHours: 36, noReplyBackoffHours: [6, 12, 24] } }),
      now: () => T0 + 2 * HOUR,
    });
    const st = coord.status(T0 + 2 * HOUR);
    assert.equal(st.friend.noReplyMode, 'backoff');
    assert.equal(st.friend.noReplyStreak, 1);
    assert.equal(st.friend.noReplyHoursCurrent, 6);
    assert.equal(st.friend.noReplyCooldownUntil, T0 + 6 * HOUR);
    store.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\nnoreply-backoff tests: ${passed} passed`);
