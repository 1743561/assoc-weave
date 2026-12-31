import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import {
  createSharedPolicy,
  SHARED_POLICY_CODE,
  SHARED_POLICY_MODE,
} from '../src/services/shared-policy.mjs';
import { createSessionGate } from '../src/provider/session-gate.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';

const OWNER_DESK = 'owner:desk';
const NOW = '2026-12-27T04:00:00.000Z';

const LEDGER = [
  { id: 'desk-1', context: { channelId: 'owner:desk' } },
  { id: 'group-1', context: { channelId: 'group:g1' } },
  { id: 'private-1', context: { channelId: 'private:p1' } },
  { id: 'session-1', context: { channelId: 'session:s1' } },
  { id: 'owner-other-1', context: { channelId: 'owner:other' } },
];

/** A hand-built fish 1.3.5 descriptor; no real fish host or data is touched. */
function makeDescriptor() {
  const sessions = JSON.parse(JSON.stringify(LEDGER));
  const state = { enabled: true, paused: false, sessions };
  const descriptor = {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:shared-policy-owner',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'shared-policy-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => state.enabled,
    isPaused: () => state.paused,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => state.sessions.some((row) => row.id === id),
    sessions: () => state.sessions,
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r1' }),
    transferStatus: () => null,
    sessionContext: () => ({ channelId: OWNER_DESK }),
    beforeMemoryStep: () => ({ channelId: OWNER_DESK }),
    contextForStep: () => ({ channelId: OWNER_DESK }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
  return { descriptor, state };
}

function makeGate(sharedOptions = {}) {
  const { descriptor, state } = makeDescriptor();
  return { descriptor, state, gate: createSessionGate(descriptor, sharedOptions) };
}

const EMPTY_RECALL_PORT = Object.freeze({
  recall: () => ({ ok: true, hits: [], gaps: [], files: [], errors: [] }),
  read: () => null,
});

const ONE_HIT_RECALL_PORT = Object.freeze({
  recall: () => ({
    ok: true,
    hits: [{ record: { id: 'rec-shared-1', gist: '渡鸦会记人脸' }, matchedWhy: 'test hit' }],
    gaps: [],
    files: [],
    errors: [],
  }),
  read: (request) => ({ ref: { id: request.id }, body: 'body', title: 'title' }),
});

const HER_WORDS = '渡鸦真的记得住人脸吗？我想知道能记多久。';
const WHY_INTERESTING = '我想知道渡鸦能记多久';
const WHY_NOW = '这一轮她自己问起';
const GAP = { known: ['渡鸦会认人'], missing: '能记多久', guesses: ['也许几个月'] };

function openQuestionArgs(opKey) {
  return {
    sessionId: 'desk-1',
    context: { channelId: OWNER_DESK },
    action: 'open_question',
    request: {
      opKey,
      herWords: HER_WORDS,
      whyInteresting: WHY_INTERESTING,
      gap: GAP,
      whyNow: WHY_NOW,
    },
  };
}

function makeProvider(t, providerOptions = {}) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  let seq = 0;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => NOW,
    newId: (prefix) => `${prefix}_sp${++seq}`,
    recallPort: EMPTY_RECALL_PORT,
    ...providerOptions,
  });
  const { descriptor, state } = makeDescriptor();
  const handle = provider.registerConsumer(descriptor);
  return { db, repo, provider, descriptor, state, handle };
}

// ---------------------------------------------------------------------------
// Policy unit: default fallback, injected reader, fail-closed matrix
// ---------------------------------------------------------------------------

test('shared policy: default no-reader fallback is owner:desk only and sharedKnown:false', () => {
  const policy = createSharedPolicy();
  assert.equal(policy.mode, SHARED_POLICY_MODE.OWNER_DESK_ONLY_FALLBACK);
  assert.equal(policy.sharedKnown, false);
  assert.equal(policy.hasReader, false);
  assert.equal(policy.sharedAccessEnabled, false);

  const ok = policy.check({ sessionId: 'desk-1', channelId: OWNER_DESK, ownerId: 'owner' });
  assert.equal(ok.allowed, true);
  assert.equal(ok.reason, SHARED_POLICY_CODE.OWNER_DESK_ONLY_FALLBACK);
  assert.equal(ok.evidence.sharedKnown, false);
  assert.equal(ok.evidence.shared, null);
  assert.equal(ok.evidence.generation, null);
  assert.equal(ok.evidence.readerCalled, false);
  assert.equal(ok.evidence.source, 'no-reader');
  assert.equal(ok.evidence.sharedAccessEnabled, false);

  for (const channelId of ['group:g1', 'private:p1', 'session:s1', 'owner:other', 'OWNER:DESK', undefined]) {
    const denied = policy.check({ sessionId: 'desk-1', channelId });
    assert.equal(denied.allowed, false, String(channelId));
    assert.equal(denied.reason, SHARED_POLICY_CODE.CHANNEL_NOT_OWNER_DESK, String(channelId));
    assert.equal(denied.evidence.sharedKnown, false);
  }
  assert.equal(
    policy.check({ sessionId: '', channelId: OWNER_DESK }).reason,
    SHARED_POLICY_CODE.INVALID_SESSION_ID,
  );
  assert.equal(policy.__debug().readerCalls, 0);
  assert.equal(policy.__debug().sharedAccessEnabled, false);
});

test('shared policy: injected reader shared=false allows owner:desk; each check re-reads it', () => {
  let calls = 0;
  let current = { shared: false, generation: 'g1' };
  const seen = [];
  const reader = (input) => {
    calls += 1;
    seen.push(input);
    return current;
  };
  const policy = createSharedPolicy({ reader });
  assert.equal(policy.mode, SHARED_POLICY_MODE.INJECTED_READER);
  assert.equal(policy.sharedKnown, false, 'not verified before the first check');

  const first = policy.check({ sessionId: 'desk-1', channelId: OWNER_DESK, ownerId: 'owner' });
  assert.equal(first.allowed, true);
  assert.equal(first.reason, SHARED_POLICY_CODE.SHARED_FALSE_OWNER_DESK);
  assert.equal(first.evidence.sharedKnown, true);
  assert.equal(first.evidence.shared, false);
  assert.equal(first.evidence.generation, 'g1');
  assert.equal(first.evidence.readerCalled, true);
  assert.equal(first.evidence.sharedAccessEnabled, false);
  assert.equal(policy.sharedKnown, true);
  assert.deepEqual(seen[0], { sessionId: 'desk-1', channelId: OWNER_DESK, ownerId: 'owner' });
  assert.equal(calls, 1);

  assert.equal(policy.check({ sessionId: 'desk-1', channelId: OWNER_DESK }).allowed, true);
  assert.equal(calls, 2);

  current = { shared: false, generation: 'g1' };
  assert.equal(policy.check({ sessionId: 'desk-1', channelId: OWNER_DESK }).allowed, true);
  assert.equal(calls, 3);

  // A non-owner channel is refused before the reader is consulted.
  assert.equal(policy.check({ sessionId: 'desk-1', channelId: 'group:g1' }).allowed, false);
  assert.equal(calls, 3);

  // A reader object with read() is accepted as well.
  const objectCalls = [];
  const objectPolicy = createSharedPolicy({
    reader: {
      read(input) {
        objectCalls.push(input);
        return { shared: false, generation: 7 };
      },
    },
  });
  assert.equal(objectPolicy.check({ sessionId: 'desk-1', channelId: OWNER_DESK }).allowed, true);
  assert.equal(objectCalls.length, 1);
});

test('shared policy: shared=true and revoked always fail closed (never "shared is fine")', () => {
  let current = { shared: true, generation: 'g1' };
  const policy = createSharedPolicy({ reader: () => current });

  const sharedTrue = policy.check({ sessionId: 'desk-1', channelId: OWNER_DESK });
  assert.equal(sharedTrue.allowed, false);
  assert.equal(sharedTrue.reason, SHARED_POLICY_CODE.SHARED_TRUE);
  assert.equal(sharedTrue.evidence.sharedKnown, true);
  assert.equal(sharedTrue.evidence.shared, true);
  assert.equal(sharedTrue.evidence.sharedAccessEnabled, false);

  // Even the generation accepted earlier does not turn shared=true into a pass.
  const sameGeneration = policy.check({
    sessionId: 'desk-1',
    channelId: OWNER_DESK,
    expectedGeneration: 'g1',
  });
  assert.equal(sameGeneration.allowed, false);
  assert.equal(sameGeneration.reason, SHARED_POLICY_CODE.SHARED_TRUE);

  current = { shared: false, generation: 'g1', revoked: true };
  const revoked = policy.check({
    sessionId: 'desk-1',
    channelId: OWNER_DESK,
    expectedGeneration: 'g1',
  });
  assert.equal(revoked.allowed, false);
  assert.equal(revoked.reason, SHARED_POLICY_CODE.SHARED_REVOKED);
  assert.equal(revoked.evidence.revoked, true);
  assert.equal(revoked.evidence.sharedAccessEnabled, false);
});

test('shared policy: reader throw, thenable, timeout and invalid results fail closed', () => {
  const thrower = createSharedPolicy({
    reader: () => {
      throw new Error('reader exploded');
    },
  });
  const thrown = thrower.check({ sessionId: 'desk-1', channelId: OWNER_DESK });
  assert.equal(thrown.allowed, false);
  assert.equal(thrown.reason, SHARED_POLICY_CODE.READER_ERROR);
  assert.equal(thrown.evidence.sharedKnown, false);

  const asyncReader = createSharedPolicy({
    reader: () => Promise.resolve({ shared: false, generation: 'g1' }),
  });
  const pending = asyncReader.check({ sessionId: 'desk-1', channelId: OWNER_DESK });
  assert.equal(pending.allowed, false);
  assert.equal(pending.reason, SHARED_POLICY_CODE.READER_ASYNC);

  let clockValue = 0;
  const slow = createSharedPolicy({
    timeoutMs: 10,
    clock: () => clockValue,
    reader: () => {
      clockValue += 11;
      return { shared: false, generation: 'g1' };
    },
  });
  const timedOut = slow.check({ sessionId: 'desk-1', channelId: OWNER_DESK });
  assert.equal(timedOut.allowed, false);
  assert.equal(timedOut.reason, SHARED_POLICY_CODE.READER_TIMEOUT);
  assert.equal(timedOut.evidence.elapsedMs, 11);

  for (const raw of [undefined, null, 42, 'no', []]) {
    const invalid = createSharedPolicy({ reader: () => raw });
    const verdict = invalid.check({ sessionId: 'desk-1', channelId: OWNER_DESK });
    assert.equal(verdict.allowed, false, String(raw));
    assert.equal(verdict.reason, SHARED_POLICY_CODE.READER_INVALID, String(raw));
  }
});

test('shared policy: throwing or non-numeric clock fails closed instead of skipping timeout', () => {
  const goodReader = () => ({ shared: false, generation: 'g1' });

  const throwingStart = createSharedPolicy({
    reader: goodReader,
    clock: () => {
      throw new Error('clock down');
    },
  });
  const startDenied = throwingStart.check({ sessionId: 'desk-1', channelId: OWNER_DESK });
  assert.equal(startDenied.allowed, false);
  assert.equal(startDenied.reason, SHARED_POLICY_CODE.CLOCK_UNAVAILABLE);
  assert.equal(startDenied.evidence.readerCalled, false, 'clock fails before the reader is asked');

  for (const value of [undefined, null, '0', Number.NaN, Infinity, true, 10n]) {
    const invalidClock = createSharedPolicy({ reader: goodReader, clock: () => value });
    const verdict = invalidClock.check({ sessionId: 'desk-1', channelId: OWNER_DESK });
    assert.equal(verdict.allowed, false, String(value));
    assert.equal(verdict.reason, SHARED_POLICY_CODE.CLOCK_UNAVAILABLE, String(value));
  }

  let ticks = 0;
  const throwingEnd = createSharedPolicy({
    reader: goodReader,
    clock: () => {
      ticks += 1;
      if (ticks === 2) throw new Error('clock died after reader');
      return 100;
    },
  });
  const endDenied = throwingEnd.check({ sessionId: 'desk-1', channelId: OWNER_DESK });
  assert.equal(endDenied.allowed, false);
  assert.equal(endDenied.reason, SHARED_POLICY_CODE.CLOCK_UNAVAILABLE);
  assert.equal(endDenied.evidence.readerCalled, true);

  let endReturn = 'not-a-number';
  let calls = 0;
  const nonNumericEnd = createSharedPolicy({
    reader: goodReader,
    clock: () => {
      calls += 1;
      return calls === 1 ? 100 : endReturn;
    },
  });
  const endInvalid = nonNumericEnd.check({ sessionId: 'desk-1', channelId: OWNER_DESK });
  assert.equal(endInvalid.allowed, false);
  assert.equal(endInvalid.reason, SHARED_POLICY_CODE.CLOCK_UNAVAILABLE);

  let backCalls = 0;
  const backwards = createSharedPolicy({
    reader: goodReader,
    clock: () => {
      backCalls += 1;
      return backCalls === 1 ? 100 : 99;
    },
  });
  const backDenied = backwards.check({ sessionId: 'desk-1', channelId: OWNER_DESK });
  assert.equal(backDenied.allowed, false);
  assert.equal(backDenied.reason, SHARED_POLICY_CODE.CLOCK_UNAVAILABLE);

  assert.throws(
    () => createSharedPolicy({ reader: goodReader, clock: 'not-a-function' }),
    /clock must be a function/,
  );

  // The gate forwards sharedClock, so an unusable clock blocks bind (and
  // authorize) instead of falling back to an allow.
  const { gate } = makeGate({
    sharedReader: goodReader,
    sharedClock: () => undefined,
  });
  const bound = gate.bind('desk-1', { channelId: OWNER_DESK });
  assert.equal(bound.ok, false);
  assert.equal(bound.bound, false);
  assert.equal(bound.reason, SHARED_POLICY_CODE.CLOCK_UNAVAILABLE);
  assert.deepEqual(gate.__debug().bound, []);
});

test('shared policy: missing or unknown shared/generation/revoked fields fail closed', () => {
  const cases = [
    [{}, SHARED_POLICY_CODE.SHARED_FIELD_MISSING],
    [{ generation: 'g1' }, SHARED_POLICY_CODE.SHARED_FIELD_MISSING],
    [{ shared: false }, SHARED_POLICY_CODE.GENERATION_FIELD_MISSING],
    [{ shared: false, generation: undefined }, SHARED_POLICY_CODE.GENERATION_FIELD_MISSING],
    [{ shared: 'false', generation: 'g1' }, SHARED_POLICY_CODE.SHARED_UNKNOWN],
    [{ shared: 'unknown', generation: 'g1' }, SHARED_POLICY_CODE.SHARED_UNKNOWN],
    [{ shared: true, generation: 'g1', revoked: 'yes' }, SHARED_POLICY_CODE.REVOKED_INVALID],
    [{ shared: false, generation: '' }, SHARED_POLICY_CODE.GENERATION_INVALID],
    [{ shared: false, generation: null }, SHARED_POLICY_CODE.GENERATION_INVALID],
    [{ shared: false, generation: Number.NaN }, SHARED_POLICY_CODE.GENERATION_INVALID],
    [{ shared: false, generation: {} }, SHARED_POLICY_CODE.GENERATION_INVALID],
  ];
  for (const [raw, expectedReason] of cases) {
    const policy = createSharedPolicy({ reader: () => raw });
    const verdict = policy.check({ sessionId: 'desk-1', channelId: OWNER_DESK });
    assert.equal(verdict.allowed, false, JSON.stringify(raw));
    assert.equal(verdict.reason, expectedReason, JSON.stringify(raw));
    assert.equal(verdict.evidence.sharedAccessEnabled, false);
  }
});

test('shared policy: a changed generation revokes an older allow (expectedGeneration)', () => {
  let calls = 0;
  let generation = 'g1';
  const policy = createSharedPolicy({
    reader: () => {
      calls += 1;
      return { shared: false, generation };
    },
  });

  const bound = policy.check({
    sessionId: 'desk-1',
    channelId: OWNER_DESK,
    expectedGeneration: 'g1',
  });
  assert.equal(bound.allowed, true);
  assert.equal(bound.evidence.generation, 'g1');

  generation = 'g2';
  const changed = policy.check({
    sessionId: 'desk-1',
    channelId: OWNER_DESK,
    expectedGeneration: 'g1',
  });
  assert.equal(changed.allowed, false);
  assert.equal(changed.reason, SHARED_POLICY_CODE.GENERATION_CHANGED);
  assert.equal(changed.evidence.sharedKnown, true);
  assert.equal(changed.evidence.shared, false);
  assert.equal(changed.evidence.generation, 'g2');
  assert.equal(changed.evidence.expectedGeneration, 'g1');
  assert.equal(calls, 2);

  // Another call with the same stale expectation stays refused; no old allow
  // is reused. A fresh binding (no expectedGeneration) reads the new state.
  assert.equal(policy.check({
    sessionId: 'desk-1',
    channelId: OWNER_DESK,
    expectedGeneration: 'g1',
  }).allowed, false);
  assert.equal(calls, 3);
  const fresh = policy.check({ sessionId: 'desk-1', channelId: OWNER_DESK });
  assert.equal(fresh.allowed, true);
  assert.equal(fresh.evidence.generation, 'g2');
});

// ---------------------------------------------------------------------------
// Session Gate wiring
// ---------------------------------------------------------------------------

test('session gate: default shared fallback keeps owner:desk and exposes sharedKnown:false', () => {
  const { gate } = makeGate();
  assert.equal(gate.sharedPolicy.sharedKnown, false);
  assert.equal(gate.__debug().shared.sharedKnown, false);
  assert.equal(gate.__debug().shared.hasReader, false);
  assert.equal(gate.__debug().shared.sharedAccessEnabled, false);

  assert.equal(gate.bind('desk-1', { channelId: OWNER_DESK }).ok, true);
  assert.equal(gate.authorize('desk-1', { channelId: OWNER_DESK }).allowed, true);
  const binding = gate.getBinding('desk-1');
  assert.equal(binding.sharedKnown, false);
  assert.equal(binding.sharedGeneration, null);
  assert.equal(binding.sharedReason, SHARED_POLICY_CODE.OWNER_DESK_ONLY_FALLBACK);

  const evidence = gate.getSharedEvidence('desk-1');
  assert.equal(evidence.allowed, true);
  assert.equal(evidence.reason, SHARED_POLICY_CODE.OWNER_DESK_ONLY_FALLBACK);
  assert.equal(evidence.phase, 'authorize');
  assert.equal(evidence.evidence.sharedKnown, false);
  assert.equal(evidence.evidence.shared, null);
  assert.equal(evidence.evidence.sharedAccessEnabled, false);

  // Non-owner ledgers still get the original Session-Gate refusal.
  assert.equal(gate.bind('group-1', { channelId: 'group:g1' }).reason, 'channel-not-owner-desk');
  assert.equal(gate.bind('group-1', { channelId: OWNER_DESK }).reason, 'ledger-channel-not-owner-desk');
});

test('session gate: injected reader is re-read on every authorize; shared/throw/missing deny', () => {
  let calls = 0;
  let mode = 'ok';
  let current = { shared: false, generation: 'g1' };
  const reader = () => {
    calls += 1;
    if (mode === 'throw') throw new Error('reader boom');
    if (mode === 'missing') return { shared: false };
    return current;
  };
  const { gate } = makeGate({ sharedReader: reader });

  assert.equal(gate.bind('desk-1', { channelId: OWNER_DESK }).ok, true);
  assert.equal(calls, 1);
  assert.equal(gate.getBinding('desk-1').sharedGeneration, 'g1');
  assert.equal(gate.getBinding('desk-1').sharedKnown, true);

  assert.equal(gate.authorize('desk-1', { channelId: OWNER_DESK }).allowed, true);
  assert.equal(calls, 2);
  let evidence = gate.getSharedEvidence('desk-1');
  assert.equal(evidence.reason, SHARED_POLICY_CODE.SHARED_FALSE_OWNER_DESK);
  assert.equal(evidence.evidence.shared, false);
  assert.equal(evidence.evidence.generation, 'g1');
  assert.equal(evidence.evidence.sharedAccessEnabled, false);

  current = { shared: true, generation: 'g1' };
  let denied = gate.authorize('desk-1', { channelId: OWNER_DESK });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, SHARED_POLICY_CODE.SHARED_TRUE);
  assert.equal(calls, 3);

  mode = 'throw';
  denied = gate.authorize('desk-1', { channelId: OWNER_DESK });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, SHARED_POLICY_CODE.READER_ERROR);
  assert.equal(calls, 4);

  mode = 'missing';
  denied = gate.authorize('desk-1', { channelId: OWNER_DESK });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, SHARED_POLICY_CODE.GENERATION_FIELD_MISSING);
  assert.equal(calls, 5);

  // Recovered reader: a fresh complete answer is re-checked and may allow
  // again; nothing is served from the old allow while it was failing.
  mode = 'ok';
  current = { shared: false, generation: 'g1' };
  assert.equal(gate.authorize('desk-1', { channelId: OWNER_DESK }).allowed, true);
  assert.equal(calls, 6);

  // A spoofed context channel still fails before the reader is asked.
  denied = gate.authorize('desk-1', { channelId: 'group:g1' });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, 'context-channel-not-owner-desk');
  assert.equal(calls, 6);
});

test('session gate: reader refusal at bind blocks binding; changed generation invalidates old bind', () => {
  let current = { shared: true, generation: 'g1' };
  const { gate } = makeGate({ sharedReader: () => current });
  const refused = gate.bind('desk-1', { channelId: OWNER_DESK });
  assert.equal(refused.ok, false);
  assert.equal(refused.bound, false);
  assert.equal(refused.code, 'NOT_OWNER');
  assert.equal(refused.reason, SHARED_POLICY_CODE.SHARED_TRUE);
  assert.deepEqual(gate.__debug().bound, []);
  assert.equal(gate.authorize('desk-1', { channelId: OWNER_DESK }).reason, 'not-bound');

  current = { shared: false, generation: 'g1' };
  assert.equal(gate.bind('desk-1', { channelId: OWNER_DESK }).ok, true);
  assert.equal(gate.authorize('desk-1', { channelId: OWNER_DESK }).allowed, true);

  current = { shared: false, generation: 'g2' };
  const changed = gate.authorize('desk-1', { channelId: OWNER_DESK });
  assert.equal(changed.allowed, false);
  assert.equal(changed.reason, SHARED_POLICY_CODE.GENERATION_CHANGED);
  // The old allow is not cached: the next call with the same stale binding
  // stays refused, with no auto-accept of the new generation.
  assert.equal(gate.authorize('desk-1', { channelId: OWNER_DESK }).reason, SHARED_POLICY_CODE.GENERATION_CHANGED);
  assert.equal(gate.getBinding('desk-1').sharedGeneration, 'g1');

  // A fresh bind reads the reader again and accepts the new generation.
  assert.equal(gate.bind('desk-1', { channelId: OWNER_DESK }).ok, true);
  assert.equal(gate.getBinding('desk-1').sharedGeneration, 'g2');
  assert.equal(gate.authorize('desk-1', { channelId: OWNER_DESK }).allowed, true);
});

// ---------------------------------------------------------------------------
// Provider wiring: bind / recall / read / write / projection share the gate
// ---------------------------------------------------------------------------

test('provider: default shared fallback is sharedKnown:false and owner:desk still works', (t) => {
  const { provider, handle, repo } = makeProvider(t);
  assert.equal(provider.sharedPolicy.sharedKnown, false);
  assert.equal(provider.__debug().sharedPolicy.hasReader, false);
  assert.equal(provider.__debug().sharedPolicy.sharedAccessEnabled, false);

  const bound = handle.bindSession('desk-1', { channelId: OWNER_DESK });
  assert.equal(bound.ok, true);
  assert.equal(handle.__debug().gate.shared.sharedKnown, false);
  assert.equal(handle.__debug().gate.bound[0].sharedGeneration, null);
  assert.equal(handle.recall({ sessionId: 'desk-1', context: { channelId: OWNER_DESK }, query: 'q' }).ok, true);
  assert.equal(handle.write(openQuestionArgs('shared-fallback-open')).ok, true);
  assert.equal(repo.findQuestions({}).length, 1);
});

test('provider: reader is re-read for bind/recall/read/write/projection; every denial is fail-closed', async (t) => {
  const readerState = {
    calls: 0,
    mode: 'ok',
    shared: false,
    generation: 'g1',
    revoked: false,
  };
  const sharedReader = () => {
    readerState.calls += 1;
    if (readerState.mode === 'throw') throw new Error('reader down');
    if (readerState.mode === 'missing') return { shared: false };
    return {
      shared: readerState.shared,
      generation: readerState.generation,
      revoked: readerState.revoked,
    };
  };

  const { provider, handle, repo } = makeProvider(t, {
    sharedReader,
    recallPort: ONE_HIT_RECALL_PORT,
  });
  assert.equal(provider.sharedPolicy.hasReader, true);

  const scope = { sessionId: 'desk-1', context: { channelId: OWNER_DESK } };
  assert.equal(handle.bindSession('desk-1', { channelId: OWNER_DESK }).ok, true);
  assert.equal(provider.sharedPolicy.sharedKnown, true);
  assert.equal(handle.__debug().gate.bound[0].sharedGeneration, 'g1');
  assert.equal(handle.recall({ ...scope, query: '渡鸦', topK: 5 }).hits.length, 1);
  assert.notEqual(handle.read({ ...scope, id: 'rec-shared-1' }), null);
  assert.equal(handle.write(openQuestionArgs('shared-reader-open')).ok, true);
  assert.equal(repo.findQuestions({}).length, 1);
  const allowedProjection = await handle.internal.projectForStep(scope);
  assert.equal(allowedProjection.ok, true);
  assert.equal(allowedProjection.code, undefined);

  const callsBefore = readerState.calls;
  readerState.shared = true;

  const recallDenied = handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.equal(recallDenied.ok, false);
  assert.deepEqual(recallDenied.errors, ['NOT_OWNER']);
  assert.deepEqual(recallDenied.hits, []);
  assert.equal(recallDenied.reason, SHARED_POLICY_CODE.SHARED_TRUE);

  assert.equal(handle.read({ ...scope, id: 'rec-shared-1' }), null);

  const writeDenied = handle.write(openQuestionArgs('shared-reader-after-shared'));
  assert.equal(writeDenied.ok, false);
  assert.equal(writeDenied.code, 'NOT_OWNER');
  assert.equal(writeDenied.reason, SHARED_POLICY_CODE.SHARED_TRUE);
  assert.equal(repo.findQuestions({}).length, 1, 'denied write must not create a question');

  const projectionDenied = handle.internal.projectForStep(scope);
  assert.equal(projectionDenied.ok, false);
  assert.equal(projectionDenied.code, 'NOT_OWNER');
  assert.equal(projectionDenied.reason, SHARED_POLICY_CODE.SHARED_TRUE);
  assert.equal(projectionDenied.text, '');
  assert.deepEqual(projectionDenied.errors, ['NOT_OWNER']);

  assert.ok(readerState.calls > callsBefore, 'every authorize path must re-read the reader');

  readerState.shared = false;
  readerState.mode = 'throw';
  assert.equal(
    handle.recall({ ...scope, query: '渡鸦', topK: 5 }).reason,
    SHARED_POLICY_CODE.READER_ERROR,
  );
  assert.equal(handle.read({ ...scope, id: 'rec-shared-1' }), null);

  readerState.mode = 'missing';
  assert.equal(
    handle.write(openQuestionArgs('shared-reader-missing')).reason,
    SHARED_POLICY_CODE.GENERATION_FIELD_MISSING,
  );
  assert.equal(handle.internal.projectForStep(scope).reason, SHARED_POLICY_CODE.GENERATION_FIELD_MISSING);

  readerState.mode = 'ok';
  readerState.generation = 'g2';
  assert.equal(
    handle.recall({ ...scope, query: '渡鸦', topK: 5 }).reason,
    SHARED_POLICY_CODE.GENERATION_CHANGED,
  );
  assert.equal(handle.read({ ...scope, id: 'rec-shared-1' }), null);

  readerState.revoked = true;
  assert.equal(handle.bindSession('desk-1', { channelId: OWNER_DESK }).reason, SHARED_POLICY_CODE.SHARED_REVOKED);
  assert.equal(handle.recall({ ...scope, query: '渡鸦', topK: 5 }).reason, 'not-bound');

  readerState.revoked = false;
  assert.equal(handle.bindSession('desk-1', { channelId: OWNER_DESK }).ok, true);
  assert.equal(handle.recall({ ...scope, query: '渡鸦', topK: 5 }).ok, true);
});
