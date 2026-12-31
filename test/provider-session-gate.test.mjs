import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CAPABILITIES_SNAPSHOT,
  DESCRIPTOR_KEYS,
} from '../src/contract/contract-shape.mjs';
import {
  createSessionGate,
  OWNER_DESK,
  SESSION_GATE_CODE,
  validateDescriptor,
} from '../src/provider/session-gate.mjs';
import { createRecallBridge } from '../src/provider/recall-bridge.mjs';

const LEDGER = [
  { id: 'desk-1', context: { channelId: 'owner:desk' } },
  { id: 'group-1', context: { channelId: 'group:g1' } },
  { id: 'private-1', context: { channelId: 'private:p1' } },
  { id: 'session-1', context: { channelId: 'session:s1' } },
  { id: 'owner-other-1', context: { channelId: 'owner:other' } },
];

/** A hand-built fish 1.4.7 descriptor carrying all 19 contract keys. */
function makeGateHarness() {
  const initial = structuredClone(LEDGER);
  const state = {
    enabled: true,
    paused: false,
    sessions: initial,
    owned: new Set(initial.map((row) => row.id)),
    throwEnabled: false,
    throwPaused: false,
    throwSessions: false,
    throwOwns: false,
  };

  const descriptor = {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:gate-owner',
    label: 'dsh-fish',
    version: '1.4.7',
    ownerId: 'gate-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => {
      if (state.throwEnabled) throw new Error('enabled boom');
      return state.enabled;
    },
    isPaused: () => {
      if (state.throwPaused) throw new Error('paused boom');
      return state.paused;
    },
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => {
      if (state.throwOwns) throw new Error('owns boom');
      return state.owned.has(id);
    },
    sessions: () => {
      if (state.throwSessions) throw new Error('sessions boom');
      return state.sessions;
    },
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r1' }),
    transferStatus: () => null,
    sessionContext: () => ({ channelId: 'owner:desk' }),
    beforeMemoryStep: () => ({ channelId: 'owner:desk' }),
    contextForStep: () => ({ channelId: 'owner:desk' }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };

  return { descriptor, state, gate: createSessionGate(descriptor) };
}

test('session gate: descriptor must carry every contract key and the 1.4.7 protocol', () => {
  const { descriptor } = makeGateHarness();
  assert.equal(validateDescriptor(descriptor), descriptor);

  for (const key of DESCRIPTOR_KEYS) {
    const copy = { ...descriptor };
    delete copy[key];
    assert.throws(() => validateDescriptor(copy), /missing required fields/, key);
  }
  assert.throws(() => validateDescriptor(null), /descriptor must be an object/);
  assert.throws(() => validateDescriptor({ ...descriptor, protocol: 'other' }), /protocol/);
  assert.throws(() => validateDescriptor({ ...descriptor, versionRange: 2 }), /versionRange/);
  assert.throws(() => validateDescriptor({ ...descriptor, id: 'not-fish' }), /id/);
  assert.throws(() => validateDescriptor({ ...descriptor, ownerId: '' }), /ownerId/);
  assert.throws(() => validateDescriptor({ ...descriptor, requires: null }), /requires/);
  assert.throws(
    () => createSessionGate({ ...descriptor, acceptHuman: null }),
    /acceptHuman/,
  );
});

test('session gate: only owner:desk binds; group/private/session/other-owner fail closed', () => {
  const { gate } = makeGateHarness();

  assert.deepEqual(gate.bind('desk-1', { channelId: OWNER_DESK }), {
    ok: true,
    bound: true,
    sessionId: 'desk-1',
    channelId: OWNER_DESK,
  });

  for (const row of LEDGER.slice(1)) {
    const bound = gate.bind(row.id, { channelId: row.context.channelId });
    assert.equal(bound.ok, false, row.id);
    assert.equal(bound.bound, false, row.id);
    assert.equal(bound.code, SESSION_GATE_CODE.NOT_OWNER, row.id);
    assert.equal(gate.authorize(row.id, { channelId: row.context.channelId }).allowed, false);
  }

  // A group session cannot be relabelled owner:desk by the caller.
  const spoof = gate.bind('group-1', { channelId: OWNER_DESK });
  assert.equal(spoof.ok, false);
  assert.equal(spoof.code, 'NOT_OWNER');
  assert.equal(spoof.reason, 'ledger-channel-not-owner-desk');
  assert.equal(gate.authorize('group-1', { channelId: OWNER_DESK }).allowed, false);

  // Only the real desk session is bound; spoof attempts did not displace it.
  assert.deepEqual(gate.__debug().bound.map((row) => row.sessionId), ['desk-1']);
  assert.equal(gate.authorize('desk-1', { channelId: OWNER_DESK }).allowed, true);

  // A failed re-bind removes the previous binding for that session (fail closed).
  assert.equal(gate.bind('desk-1', { channelId: 'group:g1' }).ok, false);
  assert.equal(gate.authorize('desk-1', { channelId: OWNER_DESK }).reason, 'not-bound');
  assert.equal(gate.bind('desk-1', { channelId: OWNER_DESK }).ok, true);
  assert.equal(gate.authorize('desk-1', { channelId: OWNER_DESK }).allowed, true);
});

test('session gate: cwd / preset / mode are never a fallback for the fish ledger', () => {
  const { gate } = makeGateHarness();

  const groupSpoof = gate.bind('group-1', {
    channelId: OWNER_DESK,
    cwd: 'D:/owner-desk',
    preset: 'owner-desk',
    mode: 'owner',
  });
  assert.equal(groupSpoof.ok, false);
  assert.equal(groupSpoof.reason, 'ledger-channel-not-owner-desk');

  const notInLedger = gate.bind('not-in-ledger', {
    channelId: OWNER_DESK,
    cwd: 'D:/owner-desk',
    preset: 'owner-desk',
  });
  assert.equal(notInLedger.ok, false);
  assert.equal(notInLedger.reason, 'session-not-owned');

  // cwd/preset without a channelId is not a channel; refuse.
  assert.equal(gate.bind('desk-1', { cwd: 'D:/owner-desk', preset: 'desk' }).ok, false);

  // Conversely cwd/preset must not block a real owner:desk ledger binding.
  assert.equal(
    gate.bind('desk-1', {
      channelId: OWNER_DESK,
      cwd: 'C:/somewhere-else',
      preset: 'group',
      mode: 'task',
    }).ok,
    true,
  );
  assert.equal(gate.authorize('desk-1', { channelId: OWNER_DESK }).allowed, true);
});

test('session gate: bind accepts channelId only, projection stays optional data', () => {
  const { gate, state } = makeGateHarness();

  assert.equal(gate.bind('desk-1', { channelId: OWNER_DESK }).ok, true);
  let binding = gate.getBinding('desk-1');
  assert.equal(binding.hasProjection, false);
  assert.equal(binding.projection, null);
  assert.equal(gate.authorize('desk-1', { channelId: OWNER_DESK }).allowed, true);
  // With a valid binding + ledger, an omitted context is allowed (stub parity).
  assert.equal(gate.authorize('desk-1').allowed, true);

  const projection = {
    projectionVersion: 1,
    turnId: 'turn-1',
    sections: [{ name: 'fish:wake-now', order: 0, text: '这一阵你总回到「潮汐」。' }],
    context: [],
  };
  assert.equal(gate.bind('desk-1', { channelId: OWNER_DESK, projection }).ok, true);
  binding = gate.getBinding('desk-1');
  assert.equal(binding.hasProjection, true);
  assert.deepEqual(binding.projection, projection);

  // fish 1.4.7's real `sessions()` row shape ({id, context}) is accepted, and
  // the test double's top-level channelId shape is accepted too.
  state.sessions = [{ id: 'desk-1', context: { channelId: OWNER_DESK } }];
  assert.equal(gate.authorize('desk-1', { channelId: OWNER_DESK }).allowed, true);
  state.sessions = [{ id: 'desk-1', channelId: OWNER_DESK }];
  assert.equal(gate.authorize('desk-1', { channelId: OWNER_DESK }).allowed, true);
});

test('session gate: every authorize re-checks enabled/paused/ledger/context/ownership', () => {
  const { gate, state } = makeGateHarness();
  gate.bind('desk-1', { channelId: OWNER_DESK });
  const check = (context = { channelId: OWNER_DESK }) => gate.authorize('desk-1', context);
  assert.equal(check().allowed, true);

  state.enabled = false;
  assert.equal(check().reason, 'disabled');
  state.enabled = true;

  state.paused = true;
  assert.equal(check().reason, 'paused');
  state.paused = false;

  assert.equal(check({ channelId: 'group:g1' }).reason, 'context-channel-not-owner-desk');
  assert.equal(check({ channelId: 'owner:other' }).allowed, false);
  assert.equal(check().allowed, true);

  const original = state.sessions;
  state.sessions = original.map((row) => (
    row.id === 'desk-1' ? { ...row, context: { channelId: 'group:g1' } } : row
  ));
  assert.equal(check().reason, 'ledger-channel-not-owner-desk');
  state.sessions = original.filter((row) => row.id !== 'desk-1');
  assert.equal(check().reason, 'session-not-in-sessions');
  state.sessions = original;

  state.owned.delete('desk-1');
  assert.equal(check().reason, 'session-not-owned');
  state.owned.add('desk-1');

  // Any descriptor throw fails closed, never allows.
  state.throwSessions = true;
  assert.equal(check().reason, 'sessions-threw');
  state.throwSessions = false;
  state.throwOwns = true;
  assert.equal(check().reason, 'owns-session-threw');
  state.throwOwns = false;
  state.throwEnabled = true;
  assert.equal(check().reason, 'disabled');
  state.throwEnabled = false;
  state.throwPaused = true;
  assert.equal(check().reason, 'paused');
  state.throwPaused = false;

  assert.equal(check().allowed, true);
});

test('session gate: release unbinds; dispose clears and is final/idempotent', () => {
  const { gate, state } = makeGateHarness();
  gate.bind('desk-1', { channelId: OWNER_DESK });
  assert.equal(gate.authorize('desk-1', { channelId: OWNER_DESK }).allowed, true);
  assert.deepEqual(gate.release('desk-1'), { released: true });
  assert.deepEqual(gate.release('desk-1'), { released: false });
  assert.equal(gate.authorize('desk-1', { channelId: OWNER_DESK }).reason, 'not-bound');

  assert.equal(gate.bind('desk-1', { channelId: OWNER_DESK }).ok, true);
  gate.dispose();
  gate.dispose();
  assert.equal(gate.isDisposed(), true);
  assert.deepEqual(gate.__debug().bound, []);
  assert.equal(gate.authorize('desk-1', { channelId: OWNER_DESK }).reason, 'disposed');
  assert.equal(gate.bind('desk-1', { channelId: OWNER_DESK }).reason, 'disposed');

  // Even if the descriptor later re-enables, a disposed gate stays closed.
  state.enabled = true;
  assert.equal(gate.authorize('desk-1', { channelId: OWNER_DESK }).allowed, false);
});

// ---------------------------------------------------------------------------
// M1-05 recall bridge (injectable port / lazy discovery only; no recall logic)
// ---------------------------------------------------------------------------

test('recall bridge: injected port gets the request and may be sync or async', async () => {
  const calls = [];
  const port = {
    recall(request) {
      calls.push({ method: 'recall', request });
      return {
        hits: [{ record: { id: 'r-1' }, matchedWhy: 'because' }],
        gaps: ['what is still missing'],
        files: [{ id: 'r-1', content: 'body', description: 'title' }],
        errors: [],
      };
    },
    read(request) {
      calls.push({ method: 'read', request });
      return { ref: { id: request.id }, body: 'body', title: 'title' };
    },
  };
  const bridge = createRecallBridge({ recallPort: port });
  const recalled = bridge.recall({ query: 'q', topK: 5 });
  assert.equal(recalled.hits[0].record.id, 'r-1');
  assert.deepEqual(recalled.gaps, ['what is still missing']);
  assert.deepEqual(bridge.read({ id: 'r-1' }), { ref: { id: 'r-1' }, body: 'body', title: 'title' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].request.query, 'q');

  const asyncBridge = createRecallBridge({
    recallPort: {
      recall: async (request) => ({ hits: [{ record: { id: request.query } }] }),
      read: async () => null,
    },
  });
  const pending = asyncBridge.recall({ query: 'async-1' });
  assert.equal(typeof pending.then, 'function');
  const resolved = await pending;
  assert.equal(resolved.hits[0].record.id, 'async-1');
});

test('recall bridge: absent port and absent service => null fallback (nothing is written)', () => {
  const bridge = createRecallBridge({
    moduleUrl: new URL('./fixtures/does-not-exist-recall-service.mjs', import.meta.url),
  });
  assert.equal(bridge.isAvailable(), false);
  assert.equal(bridge.recall({ query: 'q' }), null);
  assert.equal(bridge.read({ id: 'r-1' }), null);
  assert.equal(bridge.__debug().injected, false);
  assert.equal(bridge.__debug().portReady, false);
});

test('recall bridge: lazily discovers an M1-05 style recall service module', async () => {
  const bridge = createRecallBridge({
    moduleUrl: new URL('../fixtures/provider-recall-fixture.mjs', import.meta.url),
  });
  assert.equal(bridge.__debug().portReady, false);
  const pending = bridge.recall({ query: 'fixture-q', topK: 5 });
  assert.equal(typeof pending.then, 'function');
  const result = await pending;
  assert.equal(result.hits[0].record.id, 'fixture-record');
  assert.equal(result.hits[0].matchedWhy, 'fixture match');
  assert.equal(result.files[0].id, 'fixture-record');
  assert.deepEqual(result.gaps, ['fixture gap']);
  assert.deepEqual(bridge.read({ id: 'fixture-record' }), {
    ref: { id: 'fixture-record' },
    body: 'fixture body',
    title: 'fixture title',
  });
  assert.equal(bridge.read({ id: 'missing' }), null);
  const debug = bridge.__debug();
  assert.equal(debug.portReady, true);
  assert.equal(debug.injected, false);
  assert.equal(debug.loadError, null);
});
