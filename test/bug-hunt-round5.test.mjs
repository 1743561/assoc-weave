// Independent bug-hunt repros for M15-02 (curiosity_touch) and M15-03 (indexer).
//
// Run: node --test --test-concurrency=1 --test-isolation=none test/bug-hunt-round5.test.mjs
//
// Every test opens its own private :memory: SQLite database, uses fixed
// timestamps and writes no files (isolation.test.mjs stays green).
// The assertions describe the rule the builder's report claims; the failing
// ones are the findings in design/bug-hunt-m1-round5.md.
import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { newCuriosityRecord } from '../src/core/lifecycle.mjs';
import { createIndexer } from '../src/indexer/indexer.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { createTouchService } from '../src/services/touch-service.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { openDb } from '../src/storage/sqlite.mjs';

const T0 = '2027-02-01T00:00:00.000Z';
const OLD = '2026-11-01T00:00:00.000Z';
const SESSION = 'desk-1';
const OWNER_DESK = 'owner:desk';
const SCOPE = { sessionId: SESSION, context: { channelId: OWNER_DESK } };

let seq = 0;

function makeDescriptor() {
  const flags = { enabled: true, paused: false };
  const ledger = [{ id: SESSION, context: { channelId: OWNER_DESK } }];
  const descriptor = {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:touch-wiring',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'wired-owner-id',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => flags.enabled,
    isPaused: () => flags.paused,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => id === SESSION,
    sessions: () => ledger,
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r-touch' }),
    transferStatus: () => null,
    sessionContext: () => ({ channelId: OWNER_DESK }),
    beforeMemoryStep: () => ({ channelId: OWNER_DESK }),
    contextForStep: (payload) => ({ channelId: OWNER_DESK, projection: payload?.projection ?? null }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
  return { descriptor, flags };
}

function makeMemoryRepo(t) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => T0 });
  t.after(() => repo.close());
  return { db, repo };
}

function addCuriosity(repo, id, overrides = {}) {
  const record = newCuriosityRecord({
    id,
    now: T0,
    gist: '渡鸦能记住人脸，实验记录持续数年',
    herWords: '原来能记好几年，不过实验只有 12 只鸟',
    curiosityState: 'cooling',
    lastTouchedAt: OLD,
    touchCount: 0,
    ...overrides,
  });
  delete record.evidenceIds;
  return repo.insertRecord(record);
}

function makeWiring(t) {
  const { db, repo } = makeMemoryRepo(t);
  const provider = createAssociativeMemoryProvider({ repository: repo, now: () => T0 });
  t.after(() => provider.close());
  const { descriptor } = makeDescriptor();
  const handle = provider.registerConsumer(descriptor);
  assert.equal(handle.bindSession(SESSION, { channelId: OWNER_DESK }).ok, true);
  return { db, repo, provider, handle };
}

function makeTouch(repo) {
  return createTouchService({
    store: repo,
    now: () => T0,
    newId: (prefix) => `${prefix}_r5_${++seq}`,
    ownerId: 'r5-owner',
  });
}

function touchReq(overrides = {}) {
  return {
    sessionId: SESSION,
    attemptId: `r5_att_${++seq}`,
    recordId: 'rec_a',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-r5',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// R5-F1 — projection without a turnId shows a record but records no turn state
// ---------------------------------------------------------------------------

test('R5-F1: projectForStep without turnId still injects; shown record must not allow self_recall', async (t) => {
  const { repo, handle } = makeWiring(t);
  addCuriosity(repo, 'rec_a');

  const projected = await handle.internal.projectForStep({ ...SCOPE, query: '渡鸦' });
  assert.equal(projected.ok, true);
  assert.equal(projected.turnId, null);
  assert.ok(projected.clues.some((clue) => clue.id === 'rec_a'));
  assert.ok(projected.shownRecordIds.includes('rec_a'));
  assert.ok(projected.text.length > 0, 'the record was really injected');
  // The runtime kept no turn state for the session: the shown list is lost.
  assert.deepEqual(handle.__debug().projection.turns, []);

  const touched = handle.internal.curiosity_touch({
    ...SCOPE,
    recordId: 'rec_a',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-r5-no-turn-id',
    attemptId: 'r5_no_turn_id',
  });
  // Must be rejected as INJECTED_THIS_TURN (the record was shown this round).
  assert.equal(touched.applied, false);
  assert.equal(touched.code, 'INJECTED_THIS_TURN');
  assert.equal(repo.getRecord('rec_a').touchCount, 0);
});

// ---------------------------------------------------------------------------
// R5-F2 — addTurnContext with a new turnId silently resets shownRecordIds
// ---------------------------------------------------------------------------

test('R5-F2: noteTurnContext for another turn must not clear the shownRecordIds of the last projected turn', async (t) => {
  const { repo, handle } = makeWiring(t);
  addCuriosity(repo, 'rec_a');

  const projected = await handle.internal.projectForStep({
    ...SCOPE,
    query: '渡鸦',
    turnId: 'r5-turn-1',
    projection: { turnId: 'r5-turn-1', sections: [], context: [] },
  });
  assert.equal(projected.ok, true);
  assert.ok(projected.shownRecordIds.includes('rec_a'));

  const noted = handle.internal.noteTurnContext({ ...SCOPE, turnId: 'r5-turn-2', inquiryIds: ['inq_x'] });
  assert.equal(noted.ok, true);
  assert.deepEqual(noted.shownRecordIds, [], 'repro: a new turnId replaced the state with an empty turn');

  const touched = handle.internal.curiosity_touch({
    ...SCOPE,
    recordId: 'rec_a',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-r5-turn-2',
    attemptId: 'r5_turn_context_reset',
    turnId: 'r5-turn-1',
  });
  // Even after asserting a new turn, only projectForStep may clear shown.
  assert.equal(touched.applied, false);
  assert.equal(touched.code, 'INJECTED_THIS_TURN');
  assert.equal(repo.getRecord('rec_a').touchCount, 0);
});

// ---------------------------------------------------------------------------
// R5-F3 — FTS candidate window is exhausted by invisible rows (paused/tombstone)
// ---------------------------------------------------------------------------

test('R5-F3: a tombstoned-but-not-yet-caught-up FTS row must not hide another live match from search', (t) => {
  const { repo, db } = makeMemoryRepo(t);
  const indexer = createIndexer({ repository: repo, db, now: () => T0 });
  const add = (id) => repo.insertRecord({
    id,
    kind: 'episodic',
    entry: 'curiosity',
    domain: 'self',
    gist: '渡鸦重复',
    herWords: '重复 原话',
    confidence: 0.5,
    importance: 0.5,
    storageStrength: 0.5,
    retrievalStrength: 1.0,
    state: 'provisional',
    validFrom: T0,
    lastTouchedAt: T0,
    policyVersion: 'v1.1',
    createdAt: T0,
    updatedAt: T0,
  });
  for (let i = 0; i < 49; i += 1) add(`p${String(i).padStart(2, '0')}`);
  add('v1');
  add('v2');
  assert.equal(indexer.catchUp().indexed.length, 51);

  // Tombstones are inserted without catchUp: the FTS rows are stale ghosts.
  for (let i = 0; i < 49; i += 1) {
    repo.insertTombstone({ recordId: `p${String(i).padStart(2, '0')}`, action: 'forget', at: T0, reasonHash: null });
  }
  assert.equal(indexer.getStatus().pending, 49);

  const before = indexer.search('渡鸦', { limit: 5 });
  assert.equal(before.backend, 'fts5');
  assert.equal(before.hits.some((hit) => hit.recordId.startsWith('p')), false, 'ghosts are never returned');
  // Both live records still match; a tombstoned ghost must not occupy the window.
  assert.equal(before.total, 2);
  assert.deepEqual(before.hits.map((hit) => hit.recordId).sort(), ['v1', 'v2']);

  indexer.catchUp();
  const after = indexer.search('渡鸦', { limit: 5 });
  assert.deepEqual(after.hits.map((hit) => hit.recordId).sort(), ['v1', 'v2']);
});

test('R5-F3b: paused (invisible by default) FTS rows likewise must not crowd out visible matches', (t) => {
  const { repo, db } = makeMemoryRepo(t);
  const indexer = createIndexer({ repository: repo, db, now: () => T0 });
  for (let i = 0; i < 49; i += 1) {
    addCuriosity(repo, `p${String(i).padStart(2, '0')}`, { gist: '渡鸦重复', herWords: '重复 原话', paused: true });
  }
  addCuriosity(repo, 'v1', { gist: '渡鸦重复', herWords: '重复 原话' });
  addCuriosity(repo, 'v2', { gist: '渡鸦重复', herWords: '重复 原话' });
  assert.equal(indexer.catchUp().indexed.length, 51);

  const found = indexer.search('渡鸦', { limit: 5 });
  assert.equal(found.backend, 'fts5');
  assert.equal(found.total, 2);
  assert.deepEqual(found.hits.map((hit) => hit.recordId).sort(), ['v1', 'v2']);
});

// ---------------------------------------------------------------------------
// R5-F4 — unknown FK ids make curiosity_touch UNAVAILABLE and lose the audit
// ---------------------------------------------------------------------------

test('R5-F4: explore with an inquiry id that is in context but has no am_inquiry row must reject with an audit, not UNAVAILABLE', (t) => {
  const { repo } = makeMemoryRepo(t);
  addCuriosity(repo, 'rec_a');
  const service = makeTouch(repo);

  const beforeAudits = repo.findAudits({}).length;
  const result = service.curiosityTouch(touchReq({
    attemptId: 'r5_fk_explore',
    via: 'explore',
    inquiryId: 'inq_missing',
    inquiryIds: ['inq_missing'],
  }));
  // A missing inquiry row is an input/rule rejection that must leave an audit.
  assert.equal(result.ok, true);
  assert.equal(result.applied, false);
  assert.notEqual(result.code, 'UNAVAILABLE');
  assert.ok(repo.findAudits({}).length > beforeAudits, 'rejection must leave an audit row');
  assert.equal(repo.getRecord('rec_a').touchCount, 0);
  assert.equal(repo.getRecord('rec_a').curiosityState, 'cooling');
});

test('R5-F4b: a bogus optional questionId must not turn an otherwise valid touch into UNAVAILABLE', (t) => {
  const { repo } = makeMemoryRepo(t);
  addCuriosity(repo, 'rec_a');
  const service = makeTouch(repo);

  const result = service.curiosityTouch(touchReq({ attemptId: 'r5_fk_question', questionId: 'q_missing' }));
  assert.equal(result.ok, true);
  assert.notEqual(result.code, 'UNAVAILABLE');
  // Either reject with an audit or ignore the unknown FK without a SQL error.
  assert.equal(repo.getRecord('rec_a').touchCount, 1);
});

test('R5-F4c: success=false with a storable via and a bogus inquiryId still owes its failed-touch row and audit', (t) => {
  const { repo } = makeMemoryRepo(t);
  addCuriosity(repo, 'rec_a');
  const service = makeTouch(repo);
  const beforeTouches = repo.findTouches({}).length;
  const beforeAudits = repo.findAudits({}).length;

  const result = service.curiosityTouch(touchReq({
    attemptId: 'r5_fk_false',
    success: false,
    inquiryId: 'inq_missing',
    inquiryIds: ['inq_missing'],
  }));
  assert.equal(result.ok, true);
  assert.equal(result.code, 'TOUCH_NOT_SUCCESSFUL');
  assert.equal(repo.findTouches({}).length, beforeTouches + 1);
  assert.equal(repo.findAudits({}).length, beforeAudits + 1);
});

// ---------------------------------------------------------------------------
// R5-F5 — a missing-record INVALID is stored and permanently burns attemptId
// ---------------------------------------------------------------------------

test('R5-F5: a missing-record INVALID must not be cached as the final receipt of the attemptId', (t) => {
  const { repo } = makeMemoryRepo(t);
  const service = makeTouch(repo);

  const first = service.curiosityTouch(touchReq({ attemptId: 'r5_missing_retry', recordId: 'rec_later' }));
  assert.equal(first.ok, false);
  assert.equal(first.code, 'INVALID');

  addCuriosity(repo, 'rec_later');
  const retry = service.curiosityTouch(touchReq({ attemptId: 'r5_missing_retry', recordId: 'rec_later' }));
  // The record now exists; the same logical attempt should be retryable.
  assert.equal(retry.ok, true);
  assert.equal(retry.applied, true);
  assert.equal(repo.getRecord('rec_later').touchCount, 1);
});

// ---------------------------------------------------------------------------
// R5-F6 — associationId only has to exist, not to belong to the touched record
// ---------------------------------------------------------------------------

test('R5-F6: self_recall must only strengthen an AssociationEdge that involves the touched record', (t) => {
  const { repo } = makeMemoryRepo(t);
  addCuriosity(repo, 'rec_a');
  addCuriosity(repo, 'rec_b');
  addCuriosity(repo, 'rec_c');
  repo.insertAssociationEdge({
    id: 'edge_unrelated',
    fromRecordId: 'rec_b',
    toRecordId: 'rec_c',
    relation: 'thematic',
    why: 'unrelated to rec_a',
    strength: 0.5,
    coActivationCount: 0,
    lastActivatedAt: null,
    createdAt: T0,
    updatedAt: T0,
  });
  const service = makeTouch(repo);
  const result = service.curiosityTouch(touchReq({ attemptId: 'r5_unrelated_edge', associationId: 'edge_unrelated' }));
  assert.equal(result.applied, true);
  assert.equal(result.associationApplied, false, 'an edge with neither endpoint = the record cannot be strengthened');
  const edge = repo.getAssociationEdge('edge_unrelated');
  assert.equal(edge.coActivationCount, 0);
  assert.equal(edge.strength, 0.5);
});
