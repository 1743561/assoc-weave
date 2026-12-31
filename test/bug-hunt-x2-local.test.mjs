/**
 * Round-2 independent bug hunt (2026-12-28): X-07 new readouts + X-02 sampling
 * + M2-04 settings.section probe + M0-05 re-check.
 *
 * Pre-fix repros: assertions encode the metric definitions the code claims.
 * Only this file and design/bug-hunt-x2-local.md are new; source untouched.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';

const OWNER = 'owner:desk';
const SESSION = 'bh-x2-desk';
const T0 = '2028-04-01T09:00:00.000Z';
const scope = { sessionId: SESSION, context: { channelId: OWNER } };

let seq = 0;
const next = (prefix) => `${prefix}-${++seq}`;

function makeDescriptor() {
  const ledger = [{ id: SESSION, context: { channelId: OWNER } }];
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:bh-x2',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'bh-x2-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => true,
    isPaused: () => false,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => id === SESSION,
    sessions: () => ledger,
    requestConnection: () => ({ ok: true, pending: true, requestId: 'bh-x2-request' }),
    transferStatus: () => null,
    sessionContext: () => ({ channelId: OWNER }),
    beforeMemoryStep: () => ({ channelId: OWNER }),
    contextForStep: (payload) => ({ channelId: OWNER, projection: payload?.projection ?? null }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
}

function makeWorld(t) {
  const clock = { now: T0 };
  const repo = new Repository(openDb(':memory:'), { now: () => clock.now });
  t.after(() => repo.close());
  const provider = createAssociativeMemoryProvider({ repository: repo, now: () => clock.now });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(makeDescriptor());
  assert.equal(handle.bindSession(SESSION, { channelId: OWNER }).ok, true);
  return { repo, handle, clock };
}

function writeAnchor(handle, reviewAt, opKey = next('bh-anchor')) {
  const out = handle.write({
    ...scope,
    action: 'record_anchor',
    request: {
      opKey,
      anchorKind: 'preference',
      gist: '约定：每周日整理书架。',
      anchorSourceRef: `owner-msg:${opKey}`,
      ownerConfirmed: true,
      reviewAt,
    },
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  return out.recordId;
}

function seedRecord(handle) {
  const question = handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: next('bh-open'),
      herWords: '渡鸦真的记得住人脸吗？我想知道能记多久。',
      whyInteresting: '我想知道渡鸦能记多久',
      gap: { known: ['渡鸦会认人'], missing: '能记多久' },
      whyNow: '这一轮她自己问起',
    },
  });
  assert.equal(question.ok, true, JSON.stringify(question));
  const appraised = handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: {
      opKey: next('bh-appraise'),
      questionId: question.questionId,
      herWords: '原来能记好几年，不过实验只有 12 只鸟',
      curious: true,
      decision: 'commit',
      candidate: { kind: 'semantic', gist: '渡鸦能记住人脸，实验记录持续数年' },
    },
  });
  assert.equal(appraised.ok, true, JSON.stringify(appraised));
  return appraised.recordId;
}

// ---------------------------------------------------------------------------
// anchor_stats readout: `reviewed` has no review-cycle / state scope.
// ---------------------------------------------------------------------------

test('BH-X2-01 (X-07, 中): anchorStats marks a renewed anchor reviewed again when its NEXT review cycle becomes due', (t) => {
  const { handle, clock } = makeWorld(t);
  const id = writeAnchor(handle, '2028-04-02T09:00:00.000Z');

  clock.now = '2028-04-05T09:00:00.000Z';
  let stats = handle.internal.metrics(scope).readouts.anchorStats;
  assert.equal(stats.due, 1);
  assert.equal(stats.reviewedDue, 0);
  assert.equal(stats.reviewRate, 0);

  const renewed = handle.internal.settings.reviewAnchor({
    ...scope, opKey: 'bh-renew-1', recordId: id, decision: 'renew',
    reviewAt: '2028-05-01T00:00:00.000Z',
  });
  assert.equal(renewed.ok, true, JSON.stringify(renewed));

  // The next due cycle (reviewAt 2028-05-01) has not been reviewed at all.
  clock.now = '2028-05-02T09:00:00.000Z';
  stats = handle.internal.metrics(scope).readouts.anchorStats;
  assert.equal(stats.due, 1);
  assert.equal(stats.reviewedDue, 0, 'a past cycle\'s anchor_reviewed audit is reused as this cycle\'s review');
  assert.equal(stats.reviewRate, 0);
});

test('BH-X2-02 (X-07, 低): anchorStats keeps forgotten/retracted anchors in total/byKind/due', (t) => {
  const { handle, clock } = makeWorld(t);
  writeAnchor(handle, '2028-06-01T09:00:00.000Z');
  const goneId = writeAnchor(handle, '2028-06-02T09:00:00.000Z');

  clock.now = '2028-06-03T09:00:00.000Z';
  const before = handle.internal.metrics(scope).readouts.anchorStats;
  assert.equal(before.total, 2);

  const deleted = handle.internal.control.deleteRecord({
    ...scope, opKey: 'bh-delete-anchor', recordId: goneId,
  });
  assert.equal(deleted.ok, true, JSON.stringify(deleted));

  const after = handle.internal.metrics(scope).readouts.anchorStats;
  const queue = handle.internal.settings.anchorReviewQueue({ ...scope, includeUpcoming: true });
  assert.equal(queue.total, 1, 'anchor queue excludes the forgotten anchor');
  assert.equal(after.total, queue.total, 'anchorStats still counts the forgotten anchor');
  assert.equal(after.byKind.preference, queue.total, 'byKind still counts the forgotten anchor');
});

// ---------------------------------------------------------------------------
// deletion_residual hard metric: a read-only probe on a live record is counted
// as a cleanup result, and can make allZero false.
// ---------------------------------------------------------------------------

test('BH-X2-03 (X-07, 中): cleanup.deletionResidual on a live record emits forget_cleanup and turns deletionResidual nonzero', (t) => {
  const { handle } = makeWorld(t);
  const recordId = seedRecord(handle);

  let snap = handle.internal.metrics(scope);
  assert.equal(snap.summary.deletionResidual.cases, 0);
  assert.equal(snap.summary.deletionResidual.allZero, null);

  const probe = handle.internal.cleanup.deletionResidual({ ...scope, recordId });
  assert.equal(probe.ok, true, JSON.stringify(probe));
  assert.ok(probe.residual > 0, 'a live record still has its gist -> this is a live-record probe, not a cleanup result');

  snap = handle.internal.metrics(scope);
  assert.equal(snap.summary.deletionResidual.cases, 0,
    'a read-only probe on a live record is not a forget/cleanup case');
  assert.equal(snap.summary.deletionResidual.nonzero, 0);
  assert.equal(snap.summary.deletionResidual.allZero, null);
  assert.equal(snap.events.some((event) => event.metric === 'forget_cleanup' && event.recordId === recordId), false,
    'live-record probe emitted a forget_cleanup failed event');
});
