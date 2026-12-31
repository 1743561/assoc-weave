import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { PROVIDER_CLUE_MARKER } from '../src/services/projection.mjs';

const NOW = '2026-12-27T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSION = 'desk-1';

let sequence = 0;

function recordRow(overrides = {}) {
  sequence += 1;
  return {
    id: `rec_wire_${sequence}`,
    kind: 'semantic',
    entry: 'curiosity',
    domain: 'world',
    gist: '渡鸦能记住人脸，实验记录持续数年',
    herWords: '原来能记好几年，不过实验只有 12 只鸟',
    confidence: 0.5,
    importance: 0.5,
    storageStrength: 0.5,
    retrievalStrength: 1.0,
    state: 'provisional',
    validFrom: '2026-12-01T00:00:00.000Z',
    scope: OWNER_DESK,
    curiosityState: 'fresh',
    lastTouchedAt: NOW,
    touchCount: 0,
    touchKinds: [],
    policyVersion: 'test',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function addRecord(repo, overrides = {}) {
  return repo.insertRecord(recordRow(overrides));
}

function addQuestion(repo, overrides = {}) {
  sequence += 1;
  const interestId = overrides.interestId ?? `int_wire_${sequence}`;
  if (!repo.getInterest(interestId)) {
    repo.insertInterest({
      id: interestId,
      herWords: '渡鸦能记多久',
      whyInteresting: '想知道渡鸦的记忆',
      fromEventIds: [],
      state: 'open',
      seenAt: NOW,
      createdAt: NOW,
      updatedAt: NOW,
    });
  }
  sequence += 1;
  return repo.insertQuestion({
    id: overrides.id ?? `q_wire_${sequence}`,
    interestId,
    text: '渡鸦能记多久',
    herWords: '渡鸦能记多久',
    gap: { known: ['渡鸦会认人'], missing: '渡鸦的记忆能维持多久', guesses: [] },
    whyNow: '这一轮她自己问起',
    origin: 'conversation',
    state: 'open',
    askCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  });
}

function makeDescriptor() {
  const ledger = [{ id: SESSION, context: { channelId: OWNER_DESK } }];
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:projection-wiring',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'projection-wiring-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => true,
    isPaused: () => false,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => id === SESSION,
    sessions: () => ledger,
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r-proj' }),
    transferStatus: () => null,
    sessionContext: () => ({ channelId: OWNER_DESK }),
    beforeMemoryStep: () => ({ channelId: OWNER_DESK }),
    contextForStep: (payload) => ({
      channelId: OWNER_DESK,
      projection: payload?.projection ?? null,
    }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
}

function makeWiring(t, providerOptions = {}) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => NOW,
    ...providerOptions,
  });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(makeDescriptor());
  const bound = handle.bindSession(SESSION, { channelId: OWNER_DESK });
  assert.equal(bound.ok, true);
  return { db, repo, provider, handle };
}

const scope = { sessionId: SESSION, context: { channelId: OWNER_DESK } };

test('production projection path: handle.internal.projectForStep returns a provider-marked injection from real recall', async (t) => {
  const { repo, handle } = makeWiring(t);
  const record = addRecord(repo, { id: 'rec_wired_raven' });
  addQuestion(repo, { id: 'q_wired_1' });

  assert.equal(typeof handle.internal.projectForStep, 'function');
  assert.equal(typeof handle.internal.projectionForStep, 'function');

  const projection = { turnId: 'turn-wired-1', sections: [], context: [] };
  const out = await handle.internal.projectForStep({
    ...scope,
    query: '渡鸦',
    turnId: 'turn-wired-1',
    projection,
  });

  assert.equal(out.ok, true);
  assert.equal(out.mode, 'mixed');
  assert.equal(out.turnId, 'turn-wired-1');
  assert.ok(out.clues.length >= 1);
  assert.ok(out.clues.some((clue) => clue.kind === 'record' && clue.id === record.id));
  assert.ok(out.clues.some((clue) => clue.kind === 'question'));
  assert.equal(out.clues.filter((clue) => clue.kind === 'question').length, 1);
  assert.ok(out.text.startsWith(PROVIDER_CLUE_MARKER));
  assert.ok(out.text.includes('rec_wired_raven'));
  assert.ok(out.text.includes('来源'));
  assert.ok(out.text.includes('不确定'));
  assert.equal(out.text.includes('fish:cue'), false);
  assert.ok(out.state.shownRecordIds.includes(record.id));
  assert.equal(out.state.shownQuestionIds.length, 1);
  assert.equal(out.errors.length, 0);

  // Same turn / same state: no repeat of records or the question.
  const again = await handle.internal.projectForStep({
    ...scope,
    query: '渡鸦',
    turnId: 'turn-wired-1',
    projection,
  });
  assert.equal(again.ok, true);
  assert.equal(again.clues.length, 0);
  assert.equal(again.text, '');

  // New turn resets the turn-scope state.
  const nextTurn = await handle.internal.projectForStep({
    ...scope,
    query: '渡鸦',
    turnId: 'turn-wired-2',
    projection: { turnId: 'turn-wired-2', sections: [], context: [] },
  });
  assert.equal(nextTurn.ok, true);
  assert.ok(nextTurn.clues.length >= 1);
});

test('production projection path: uses descriptor.contextForStep when no context is passed, and scans projection.sections/context', async (t) => {
  const { repo, handle } = makeWiring(t);
  addRecord(repo, { id: 'rec_ctx_raven' });
  const q = addQuestion(repo, { id: 'q_ctx_1' });

  // Fish-shaped payload: context comes from descriptor.contextForStep's
  // return ({...stepContext, projection}).
  const first = await handle.internal.projectForStep({
    sessionId: SESSION,
    query: '渡鸦',
    projection: { turnId: 'turn-ctx-1', sections: [], context: [] },
  });
  assert.equal(first.ok, true);
  assert.ok(first.clues.length >= 1);

  // A projection that already contains the question text suppresses it.
  const second = await handle.internal.projectForStep({
    sessionId: SESSION,
    query: '渡鸦',
    projection: {
      turnId: 'turn-ctx-2',
      sections: [{ name: 'fish:wake-now', text: `这一阵你总回到「${q.text}」` }],
      context: [],
    },
  });
  assert.equal(second.ok, true);
  assert.equal(second.clues.filter((clue) => clue.kind === 'question').length, 0);

  // A projection that already contains the record id suppresses that record.
  const third = await handle.internal.projectForStep({
    sessionId: SESSION,
    query: '渡鸦',
    projection: {
      turnId: 'turn-ctx-3',
      sections: [],
      context: [{ name: 'fish:cue', text: '刚说过 rec_ctx_raven 的事' }],
    },
  });
  assert.equal(third.ok, true);
  assert.equal(third.clues.some((clue) => clue.id === 'rec_ctx_raven'), false);
});

test('production projection path: gated by the Session Gate and cleared on release/dispose', async (t) => {
  const { repo, handle } = makeWiring(t);
  addRecord(repo, { id: 'rec_gate_raven' });

  const unknown = await handle.internal.projectForStep({
    sessionId: 'not-a-session',
    context: { channelId: OWNER_DESK },
    query: '渡鸦',
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'NOT_OWNER');
  assert.deepEqual(unknown.clues, []);
  assert.equal(unknown.text, '');

  const group = await handle.internal.projectForStep({
    sessionId: SESSION,
    context: { channelId: 'group:g1' },
    query: '渡鸦',
  });
  assert.equal(group.ok, false);
  assert.equal(group.code, 'NOT_OWNER');

  const allowed = await handle.internal.projectForStep({ ...scope, query: '渡鸦', turnId: 't-gate' });
  assert.equal(allowed.ok, true);
  assert.ok(allowed.clues.length >= 1);

  handle.releaseSession(SESSION);
  const released = await handle.internal.projectForStep({ ...scope, query: '渡鸦' });
  assert.equal(released.ok, false);
  assert.equal(released.code, 'NOT_OWNER');
});

test('acceptance: 50 real handle.internal.projectForStep projections never change lastTouchedAt / touchCount / curiosityState', async (t) => {
  const { repo, handle } = makeWiring(t);
  addRecord(repo, { id: 'rec_fifty_1' });
  addRecord(repo, { id: 'rec_fifty_2' });
  addQuestion(repo, { id: 'q_fifty_1' });

  const before = structuredClone(repo.findRecords({}));
  const touchesBefore = repo.findTouches({}).length;
  const auditsBefore = repo.findAudits({}).length;
  const metaBefore = repo.listMeta();
  let shown = 0;

  for (let index = 0; index < 50; index += 1) {
    const turnId = `turn-fifty-${index}`;
    const out = await handle.internal.projectForStep({
      ...scope,
      query: '渡鸦',
      mode: ['companion', 'task', 'mixed'][index % 3],
      turnId,
      projection: { turnId, sections: [], context: [] },
    });
    assert.equal(out.ok, true);
    assert.ok(out.clues.length >= 1);
    shown += out.clues.length;
    for (const clue of out.clues) {
      assert.equal(typeof clue.uncertainty, 'string');
      assert.equal(typeof clue.id, 'string');
    }
  }
  assert.ok(shown >= 50);

  assert.deepEqual(repo.findRecords({}), before);
  for (const old of before) {
    const now = repo.getRecord(old.id);
    assert.equal(now.lastTouchedAt, old.lastTouchedAt);
    assert.equal(now.touchCount, old.touchCount);
    assert.equal(now.curiosityState, old.curiosityState);
  }
  assert.equal(repo.findTouches({}).length, touchesBefore);
  assert.equal(repo.findAudits({}).length, auditsBefore);
  assert.deepEqual(repo.listMeta(), metaBefore);
});

test('provider wiring: timeoutMs/clock from createAssociativeMemoryProvider reaches the recall service (empty UNAVAILABLE)', async (t) => {
  let ticks = 0;
  const { repo, handle } = makeWiring(t, {
    recallTimeoutMs: 1,
    recallClock: () => {
      ticks += 1;
      return ticks * 1000;
    },
  });
  addRecord(repo, { id: 'rec_timeout_raven' });

  const result = await handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNAVAILABLE');
  assert.deepEqual(result.hits, []);
  assert.deepEqual(result.files, []);
  assert.deepEqual(result.errors, ['UNAVAILABLE']);
  assert.ok(ticks > 0);
});
