import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import {
  DERIVED_VIEWS_VERSION,
  deriveConcernState,
  deriveFeelingNote,
  deriveRelationshipState,
  rebuildDerivedViews,
} from '../src/services/derived-views.mjs';

const T0 = '2027-04-01T09:00:00.000Z';
const T1 = '2027-04-02T09:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSION = 'x06-views-desk';
const OTHER_SESSION = 'x06-views-group';
const REVIEW_AT = '2028-01-01T00:00:00.000Z';

function makeDescriptor() {
  const ledger = [
    { id: SESSION, context: { channelId: OWNER_DESK } },
    { id: OTHER_SESSION, context: { channelId: 'group:g1' } },
  ];
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:x06-views',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'x06-views-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => true,
    isPaused: () => false,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => ledger.some((row) => row.id === id),
    sessions: () => ledger,
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r-x06-views' }),
    transferStatus: () => null,
    sessionContext: () => ({ channelId: OWNER_DESK }),
    beforeMemoryStep: () => ({ channelId: OWNER_DESK }),
    contextForStep: (payload) => ({ channelId: OWNER_DESK, projection: payload?.projection ?? null }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
}

function makeWorld(t) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => T0 });
  t.after(() => repo.close());
  const provider = createAssociativeMemoryProvider({ repository: repo, now: () => T0 });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(makeDescriptor());
  const bound = handle.bindSession(SESSION, { channelId: OWNER_DESK });
  assert.equal(bound.ok, true, JSON.stringify(bound));
  return { db, repo, provider, handle, scope: { sessionId: SESSION, context: { channelId: OWNER_DESK } } };
}

let seq = 0;
function openQuestion(handle, scope, herWords) {
  const out = handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: `x06v-open-${++seq}`,
      herWords,
      whyInteresting: 'X-06 derived views test',
      gap: { known: ['已知'], missing: '还缺答案', guesses: [] },
      whyNow: '测试派生视图',
    },
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  return out.questionId;
}

function appraise(handle, scope, questionId, overrides = {}) {
  return handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: {
      opKey: `x06v-appraise-${++seq}`,
      questionId,
      herWords: '这一轮的自评原话',
      curious: true,
      decision: 'commit',
      resolved: false,
      candidate: { kind: 'semantic', gist: '一条记录' },
      ...overrides,
    },
  });
}

test('X-06 #3 pure: RelationshipState only uses shared/preference usable records; unknown fields are not invented', () => {
  const records = [
    { id: 'r-shared', domain: 'shared', kind: 'episodic', state: 'active' },
    { id: 'r-pref', domain: 'self', entry: 'anchor', anchorKind: 'preference', state: 'active' },
    { id: 'r-pref2', domain: 'self', anchor_kind: 'preference', state: 'provisional' },
    { id: 'r-forgotten', domain: 'shared', state: 'forgotten' },
    { id: 'r-retracted', anchorKind: 'preference', state: 'retracted' },
    { id: 'r-superseded', domain: 'shared', state: 'superseded' },
    { id: 'r-expired', domain: 'shared', state: 'expired' },
    { id: 'r-plain', domain: 'world', entry: 'curiosity', state: 'active' },
    { id: 'r-directive', entry: 'anchor', anchorKind: 'owner_directive', state: 'active' },
  ];
  const before = JSON.stringify(records);
  const view = deriveRelationshipState(records, { refreshedAt: T1 });
  assert.equal(view.schema, DERIVED_VIEWS_VERSION);
  assert.equal(view.view, 'RelationshipState');
  assert.equal(view.readOnly, true);
  assert.deepEqual(view.preferenceTags, ['preference', 'shared']);
  assert.equal(view.tone, null);
  assert.deepEqual(view.boundaries, []);
  assert.deepEqual(view.sourceRecordIds, ['r-pref', 'r-pref2', 'r-shared']);
  assert.equal(view.refreshedAt, T1);
  assert.equal(JSON.stringify(records), before, 'must not mutate input');
  assert.equal(Object.isFrozen(view), true);

  const empty = deriveRelationshipState([], {});
  assert.deepEqual(empty.preferenceTags, []);
  assert.deepEqual(empty.sourceRecordIds, []);
  assert.equal(empty.refreshedAt, null);
  assert.throws(() => deriveRelationshipState(null), TypeError);
});

test('X-06 #3 pure: FeelingNote takes the latest shared/self episodic herWords verbatim; mood stays null', () => {
  const records = [
    { id: 'f-old', kind: 'episodic', domain: 'shared', herWords: '旧的一句', state: 'active', updatedAt: T0 },
    { id: 'f-new', kind: 'episodic', domain: 'self', herWords: '新的一句', state: 'provisional', updatedAt: T1 },
    { id: 'f-semantic', kind: 'semantic', domain: 'self', herWords: '不是 episodic', state: 'active', updatedAt: T1 },
    { id: 'f-task', kind: 'episodic', domain: 'task', herWords: '不是 shared/self', state: 'active', updatedAt: T1 },
    { id: 'f-world', kind: 'episodic', domain: 'world', herWords: '不是 shared/self', state: 'active', updatedAt: T1 },
    { id: 'f-forgotten', kind: 'episodic', domain: 'shared', herWords: '已忘', state: 'forgotten', updatedAt: T1 },
    { id: 'f-null', kind: 'episodic', domain: 'shared', herWords: null, state: 'active', updatedAt: T0 },
  ];
  const view = deriveFeelingNote(records);
  assert.equal(view.view, 'FeelingNote');
  assert.equal(view.readOnly, true);
  assert.equal(view.mood, null);
  assert.equal(view.herWords, '新的一句');
  assert.deepEqual(view.sourceRecordIds, ['f-new', 'f-null', 'f-old']);
  assert.equal(view.updatedAt, T1);

  const empty = deriveFeelingNote([]);
  assert.equal(empty.herWords, null);
  assert.equal(empty.updatedAt, null);
  assert.deepEqual(empty.sourceRecordIds, []);
  assert.equal(deriveFeelingNote([{ id: 'x', kind: 'episodic', domain: 'shared', state: 'active' }]).herWords, null);
  assert.throws(() => deriveFeelingNote('nope'), TypeError);
});

test('X-06 #3 pure: ConcernState uses open/parked questions + open contradictions only; topic stays null', () => {
  const questions = [
    { id: 'q-open', state: 'open', updatedAt: T0 },
    { id: 'q-parked', state: 'parked', updatedAt: T1 },
    { id: 'q-answered', state: 'answered', updatedAt: T1 },
    { id: 'q-retired', state: 'retired', updatedAt: T1 },
    { id: 'q-incheck', state: 'in_check', updatedAt: T1 },
  ];
  const contradictions = [
    { id: 'c-open', state: 'open', updatedAt: T1 },
    { id: 'c-resolved', state: 'resolved', updatedAt: T1 },
    { id: 'c-dismissed', state: 'dismissed', updatedAt: T1 },
  ];
  const view = deriveConcernState(questions, contradictions);
  assert.equal(view.view, 'ConcernState');
  assert.equal(view.readOnly, true);
  assert.equal(view.topic, null);
  assert.deepEqual(view.openQuestionIds, ['q-open', 'q-parked']);
  assert.deepEqual(view.contradictionIds, ['c-open']);
  assert.equal(view.updatedAt, T1);

  const empty = deriveConcernState([], []);
  assert.deepEqual(empty.openQuestionIds, []);
  assert.deepEqual(empty.contradictionIds, []);
  assert.equal(empty.updatedAt, null);
  assert.throws(() => deriveConcernState([], null), TypeError);
});

test('X-06 #3 pure: rebuildDerivedViews is deterministic, read-only and tolerates empty inputs', () => {
  const input = {
    records: [
      { id: 'r1', domain: 'shared', kind: 'episodic', herWords: '你好', state: 'active', updatedAt: T0 },
      { id: 'r2', entry: 'anchor', anchorKind: 'preference', domain: 'self', state: 'active', updatedAt: T0 },
    ],
    questions: [{ id: 'q1', state: 'open', updatedAt: T0 }],
    contradictions: [{ id: 'c1', state: 'open', updatedAt: T0 }],
  };
  const snapshot = JSON.stringify(input);
  const a = rebuildDerivedViews(input, { rebuiltAt: T0 });
  const b = rebuildDerivedViews(input, { rebuiltAt: T0 });
  assert.deepEqual(a, b);
  assert.equal(a.schema, DERIVED_VIEWS_VERSION);
  assert.equal(a.readOnly, true);
  assert.equal(a.rebuiltAt, T0);
  assert.deepEqual(a.relationshipState.sourceRecordIds, ['r1', 'r2']);
  assert.equal(a.feelingNote.herWords, '你好');
  assert.deepEqual(a.concernState.openQuestionIds, ['q1']);
  assert.deepEqual(a.concernState.contradictionIds, ['c1']);
  assert.equal(JSON.stringify(input), snapshot);
  const empty = rebuildDerivedViews();
  assert.deepEqual(empty.relationshipState.sourceRecordIds, []);
  assert.equal(empty.feelingNote.herWords, null);
  assert.deepEqual(empty.concernState.openQuestionIds, []);
  assert.equal(empty.rebuiltAt, null);
});

test('X-06 #3 wiring: gated handle.internal.views rebuilds from real canonical rows and never writes', async (t) => {
  const { handle, scope, repo } = makeWorld(t);

  // shared episodic record
  const q1 = openQuestion(handle, scope, 'shared 问题：那天一起散步算什么？');
  const shared = appraise(handle, scope, q1, {
    herWords: '那天一起在雨里散步很安心',
    domain: 'shared',
    candidate: { kind: 'episodic', gist: '一起在雨里散步' },
  });
  assert.equal(shared.ok, true, JSON.stringify(shared));
  // self semantic record (not episodic => not in FeelingNote)
  const q2 = openQuestion(handle, scope, 'self 问题：我为什么喜欢雨天？');
  const self = appraise(handle, scope, q2, {
    herWords: '我喜欢下雨的味道',
    domain: 'self',
    candidate: { kind: 'semantic', gist: '我喜欢雨天' },
  });
  assert.equal(self.ok, true, JSON.stringify(self));
  // preference anchor
  const pref = handle.write({
    ...scope,
    action: 'record_anchor',
    request: {
      opKey: `x06v-anchor-${++seq}`,
      gist: '周末上午不要提醒开会',
      herWords: '周末上午别吵我',
      kind: 'semantic',
      domain: 'self',
      anchorKind: 'preference',
      anchorSourceRef: 'owner-msg-pref-x06',
      ownerConfirmed: true,
      reviewAt: REVIEW_AT,
    },
  });
  assert.equal(pref.ok, true, JSON.stringify(pref));
  // parked question
  const q3 = openQuestion(handle, scope, 'parked 问题：以后再说');
  const parked = appraise(handle, scope, q3, {
    opKey: `x06v-park-${++seq}`,
    curious: false,
    herWords: '',
    decision: 'park',
    candidate: null,
  });
  // The curiosity write gate rejects the non-curious appraisal, but the
  // question state outcome still applies (parked) per write-service semantics.
  assert.equal(parked.ok, false, JSON.stringify(parked));
  assert.equal(parked.code, 'NOT_CURIOUS');
  // open contradiction (conflicts with the shared record)
  const q4 = openQuestion(handle, scope, '矛盾问题：我那天的感觉是别的原因？');
  const conflict = appraise(handle, scope, q4, {
    herWords: '可能只是因为那天不用上班',
    conflictsWith: [shared.recordId],
    candidate: { kind: 'semantic', gist: '也许只是因为不用上班' },
  });
  assert.equal(conflict.ok, true, JSON.stringify(conflict));
  assert.ok(conflict.contradictionId);

  const recordsBefore = JSON.stringify(repo.findRecords({}));
  const questionsBefore = JSON.stringify(repo.findQuestions({}));
  const contradictionsBefore = JSON.stringify(repo.findContradictions({}));

  const views = handle.internal.views.snapshot({ ...scope });
  assert.equal(views.ok, true, JSON.stringify(views));
  assert.equal(views.schema, DERIVED_VIEWS_VERSION);
  assert.equal(views.readOnly, true);
  assert.equal(views.rebuiltAt, T0);
  assert.deepEqual(views.relationshipState.sourceRecordIds, [shared.recordId, pref.recordId].sort());
  assert.deepEqual(views.relationshipState.preferenceTags, ['preference', 'shared']);
  assert.equal(views.relationshipState.tone, null);
  assert.deepEqual(views.relationshipState.boundaries, []);
  assert.deepEqual(views.feelingNote.sourceRecordIds, [shared.recordId]);
  assert.equal(views.feelingNote.herWords, '那天一起在雨里散步很安心');
  assert.equal(views.feelingNote.mood, null);
  assert.ok(views.concernState.openQuestionIds.includes(q3), 'parked question is a concern');
  assert.ok(views.concernState.openQuestionIds.includes(q4));
  assert.equal(views.concernState.openQuestionIds.includes(q2), true, 'unresolved open question stays');
  assert.ok(views.concernState.contradictionIds.includes(conflict.contradictionId));
  assert.equal(views.concernState.topic, null);

  // Deterministic rebuild and zero writes.
  const again = handle.internal.views.rebuild({ ...scope });
  assert.deepEqual(again, views);
  assert.equal(JSON.stringify(repo.findRecords({})), recordsBefore);
  assert.equal(JSON.stringify(repo.findQuestions({})), questionsBefore);
  assert.equal(JSON.stringify(repo.findContradictions({})), contradictionsBefore);

  // Gate: explicit sessionId + owner:desk only; rejected calls return NOT_OWNER.
  assert.equal(handle.internal.views.snapshot({}).ok, false);
  assert.equal(handle.internal.views.snapshot({}).code, 'NOT_OWNER');
  const wrong = handle.internal.views.snapshot({ sessionId: OTHER_SESSION, context: { channelId: 'group:g1' } });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.code, 'NOT_OWNER');
  const spoof = handle.internal.views.snapshot({ sessionId: OTHER_SESSION, context: { channelId: OWNER_DESK } });
  assert.equal(spoof.ok, false);
  assert.equal(spoof.code, 'NOT_OWNER');
  // legacy alias exists and is the same gated function
  assert.equal(handle.internal.derivedViews({ ...scope }).ok, true);
});
