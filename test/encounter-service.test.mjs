import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MEMORY_PROTOCOL_SNAPSHOT,
  MEMORY_VERSION_SNAPSHOT,
} from '../src/contract/contract-shape.mjs';
import { ENCOUNTER_TTL_MS } from '../src/core/constants.mjs';
import { createEncounter } from '../src/core/encounter.mjs';
import { newCuriosityRecord } from '../src/core/lifecycle.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import {
  ENCOUNTER_SERVICE_AUDIT,
  ENCOUNTER_SERVICE_CODES,
  createEncounterService,
} from '../src/services/encounter-service.mjs';
import { createWriteService } from '../src/services/write-service.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { openDb } from '../src/storage/sqlite.mjs';

// Fixed timestamps only; every database is a real Repository over an
// in-memory SQLite connection (same schema/migrations as production).
const T0 = '2027-04-01T09:00:00.000Z';
const T0_MS = Date.parse(T0);
const TTL_AT = new Date(T0_MS + ENCOUNTER_TTL_MS).toISOString();
const OWNER_DESK = 'owner:desk';
const ZERO_NOVELTY = Object.freeze({
  unfamiliarity: 0,
  surprise: 0,
  partialFamiliarity: 0,
  learnability: 0,
  cost: 0,
});

function makeWorld(t, start = T0) {
  const clock = { now: start };
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => clock.now });
  t.after(() => repo.close());
  let seq = 0;
  const newId = (prefix) => `${prefix}_enc${++seq}`;
  const writeService = createWriteService({ store: repo, now: () => clock.now, newId });
  const encounter = createEncounterService({
    store: repo,
    writeService,
    now: () => clock.now,
    newId,
  });
  return {
    db,
    repo,
    write: writeService,
    encounter,
    newId,
    clock,
    setNow(value) {
      clock.now = value;
    },
  };
}

let opSeq = 0;

function recordRequest(overrides = {}) {
  return {
    opKey: `enc-record-op-${++opSeq}`,
    sourceKind: 'world_look',
    sourceRef: 'world:look:17',
    observedCue: '窗台上停着一只没见过的虫',
    ...overrides,
  };
}

function sparkRequest(encounterId, overrides = {}) {
  return {
    opKey: `enc-spark-op-${++opSeq}`,
    encounterId,
    curious: true,
    herWords: '这只虫为什么发亮？我想知道。',
    whyNow: '看到窗台上发亮的虫',
    gap: { known: [], missing: '这是什么虫', guesses: [] },
    ...overrides,
  };
}

function idempotencyCount(db) {
  return db.prepare('SELECT COUNT(*) AS n FROM am_idempotency').get().n;
}

function audits(repo, filter) {
  return repo.findAudits(filter);
}

function sideTableCounts(repo) {
  return {
    records: repo.findRecords({}).length,
    touches: repo.findTouches({}).length,
    evidence: repo.findEvidence({}).length,
    inquiries: repo.findInquiries({}).length,
    questions: repo.findQuestions({}).length,
    interests: repo.findInterests({}).length,
    appraisals: repo.findAppraisals({}).length,
  };
}

function assertNoLongTermSideEffects(repo) {
  assert.deepEqual(sideTableCounts(repo), {
    records: 0,
    touches: 0,
    evidence: 0,
    inquiries: 0,
    questions: 0,
    interests: 0,
    appraisals: 0,
  });
}

function makeDescriptor() {
  const flags = { enabled: true, paused: false };
  const descriptor = {
    protocol: MEMORY_PROTOCOL_SNAPSHOT,
    versionRange: MEMORY_VERSION_SNAPSHOT,
    id: 'dsh-fish:m15-06-owner',
    label: 'm15-06 encounter test descriptor',
    version: '1.0.0',
    ownerId: 'm15-06-owner',
    requires: [],
    isEnabled: () => flags.enabled,
    isPaused: () => flags.paused,
    setEnabled: (value) => {
      flags.enabled = value === true;
    },
    ownsSession: (sessionId) => sessionId === 'desk-1',
    sessions: () => [{ id: 'desk-1', channelId: OWNER_DESK }],
    requestConnection: () => ({ ok: true }),
    transferStatus: () => ({ state: 'idle' }),
    sessionContext: () => null,
    beforeMemoryStep: () => null,
    contextForStep: () => null,
    sanitizeMemory: (value) => value,
    acceptHuman: () => null,
  };
  return { descriptor, flags };
}

const INERT_RECALL_PORT = Object.freeze({
  recall: () => ({ ok: true, hits: [], gaps: [], files: [], errors: [] }),
  read: () => null,
});

const SCOPE = { sessionId: 'desk-1', context: { channelId: OWNER_DESK } };

function makeProviderWorld(t, options = {}) {
  const world = makeWorld(t);
  const provider = createAssociativeMemoryProvider({
    repository: world.repo,
    now: () => world.clock.now,
    newId: world.newId,
    recallPort: INERT_RECALL_PORT,
    ...options,
  });
  t.after(() => provider.close());
  const { descriptor, flags } = makeDescriptor();
  const handle = provider.registerConsumer(descriptor);
  return { ...world, provider, handle, descriptor, flags };
}

function bindDesk(handle) {
  const bound = handle.bindSession('desk-1', { channelId: OWNER_DESK });
  assert.equal(bound.ok, true, JSON.stringify(bound));
}

// ---------------------------------------------------------------------------
// record_encounter
// ---------------------------------------------------------------------------

test('record_encounter writes noticed Encounter with now+24h TTL, all cue fields and one audit', (t) => {
  const w = makeWorld(t);
  const occurredAt = '2027-04-01T08:00:00.000Z';
  const result = w.encounter.recordEncounter({
    opKey: 'record-1',
    sourceKind: 'world_look',
    sourceRef: 'world:look:17',
    observedCue: '窗台上停着一只没见过的虫',
    contextSnippet: '只作 cue，不是 Evidence',
    occurredAt,
    entityKeys: ['小虫', '窗台'],
    noveltySignal: { unfamiliarity: 0.9, surprise: 0.5 },
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.replayed, false);
  assert.equal(typeof result.encounterId, 'string');
  const enc = result.encounter;
  assert.equal(enc.id, result.encounterId);
  assert.equal(enc.state, 'noticed');
  assert.equal(enc.ttlAt, TTL_AT);
  assert.equal(enc.occurredAt, occurredAt);
  assert.equal(enc.createdAt, T0);
  assert.equal(enc.updatedAt, T0);
  assert.equal(enc.sourceKind, 'world_look');
  assert.equal(enc.sourceRef, 'world:look:17');
  assert.equal(enc.observedCue, '窗台上停着一只没见过的虫');
  assert.equal(enc.contextSnippet, '只作 cue，不是 Evidence');
  assert.deepEqual(enc.entityKeys, ['小虫', '窗台']);
  assert.deepEqual(enc.noveltySignal, {
    ...ZERO_NOVELTY,
    unfamiliarity: 0.9,
    surprise: 0.5,
  });
  assert.deepEqual(w.repo.getEncounter(enc.id), enc);

  const noticed = audits(w.repo, { objectId: enc.id, action: ENCOUNTER_SERVICE_AUDIT.NOTICED });
  assert.equal(noticed.length, 1);
  assert.equal(noticed[0].objectType, 'am_encounter');
  assert.equal(noticed[0].actor, 'provider');
  assert.equal(noticed[0].policyVersion, 'associative-memory-v1.1-m0');
  assert.equal(noticed[0].note, 'sourceKind=world_look');
  assert.equal(JSON.stringify(w.repo.findAudits({})).includes('窗台'), false);

  assertNoLongTermSideEffects(w.repo);

  // Optional fields default exactly as the pure core rule says.
  const minimal = w.encounter.recordEncounter({
    opKey: 'record-1-minimal',
    sourceKind: 'read_snippet',
    sourceRef: 'read:9',
    observedCue: '一句话里出现了没听过的词',
  });
  assert.equal(minimal.ok, true, JSON.stringify(minimal));
  assert.equal(minimal.encounter.occurredAt, T0);
  assert.equal(minimal.encounter.contextSnippet, null);
  assert.deepEqual(minimal.encounter.entityKeys, []);
  assert.deepEqual(minimal.encounter.noveltySignal, ZERO_NOVELTY);
  assert.equal(minimal.encounter.ttlAt, TTL_AT);
});

test('record_encounter: required fields and sourceKind are validated without writing anything', (t) => {
  const w = makeWorld(t);
  const base = {
    opKey: 'required-base',
    sourceKind: 'world_look',
    sourceRef: 'world:look:1',
    observedCue: '一只虫',
  };
  for (const field of ['sourceKind', 'sourceRef', 'observedCue']) {
    const request = { ...base, opKey: `required-missing-${field}` };
    delete request[field];
    const missing = w.encounter.recordEncounter(request);
    assert.equal(missing.ok, false, field);
    assert.equal(missing.code, 'INVALID', field);
    assert.equal(missing.replayed, false, field);
  }

  const badSourceKind = w.encounter.recordEncounter({
    ...base,
    opKey: 'required-bad-source-kind',
    sourceKind: 'dream',
  });
  assert.equal(badSourceKind.ok, false);
  assert.equal(badSourceKind.code, 'INVALID');

  for (const [field, value] of [['sourceRef', '   '], ['observedCue', '   ']]) {
    const blank = w.encounter.recordEncounter({
      ...base,
      opKey: `required-blank-${field}`,
      [field]: value,
    });
    assert.equal(blank.ok, false, field);
    assert.equal(blank.code, 'INVALID', field);
  }

  const { opKey: _notUsed, ...withoutOpKey } = base;
  const missingOpKey = w.encounter.recordEncounter(withoutOpKey);
  assert.equal(missingOpKey.ok, false);
  assert.equal(missingOpKey.code, 'INVALID');

  // Optional field types are still validated by the pure core createEncounter.
  for (const [suffix, overrides] of [
    ['entityKeys', { entityKeys: 'not-an-array' }],
    ['novelty', { noveltySignal: { unfamiliarity: 2 } }],
    ['snippet', { contextSnippet: 42 }],
  ]) {
    const invalid = w.encounter.recordEncounter({
      ...base,
      opKey: `required-optional-${suffix}`,
      ...overrides,
    });
    assert.equal(invalid.ok, false, suffix);
    assert.equal(invalid.code, 'INVALID', suffix);
  }

  assert.equal(w.repo.findEncounters({}).length, 0);
  assert.equal(w.repo.findAudits({}).length, 0);
  assert.equal(idempotencyCount(w.db), 0, 'failed validations leave no opKey placeholder');
});

test('record_encounter opKey replays the same Encounter and rejects a changed payload with STALE', (t) => {
  const w = makeWorld(t);
  const request = recordRequest({ opKey: 'record-replay-1' });
  const first = w.encounter.recordEncounter(request);
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);

  const replay = w.encounter.recordEncounter({ ...request });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.encounterId, first.encounterId);
  assert.deepEqual(replay.encounter, first.encounter);
  assert.equal(w.repo.findEncounters({}).length, 1);
  assert.equal(audits(w.repo, { action: ENCOUNTER_SERVICE_AUDIT.NOTICED }).length, 1);

  const conflict = w.encounter.recordEncounter({ ...request, observedCue: '换了一个 cue' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'STALE');
  assert.equal(w.repo.findEncounters({}).length, 1);
  assert.equal(audits(w.repo, { action: ENCOUNTER_SERVICE_AUDIT.NOTICED }).length, 1);

  // After the conflict the original payload still replays.
  assert.equal(w.encounter.recordEncounter({ ...request }).replayed, true);

  const second = w.encounter.recordEncounter(recordRequest({ opKey: 'record-second' }));
  assert.equal(second.ok, true);
  assert.notEqual(second.encounterId, first.encounterId);
  assert.equal(w.repo.findEncounters({}).length, 2);
});

// ---------------------------------------------------------------------------
// TTL sweep
// ---------------------------------------------------------------------------

test('TTL boundary: 1ms before ttlAt is not expired; exactly at ttlAt becomes expired', (t) => {
  const w = makeWorld(t);
  const recorded = w.encounter.recordEncounter(recordRequest({ opKey: 'ttl-record' }));
  assert.equal(recorded.ok, true);
  const id = recorded.encounterId;

  const before = w.encounter.sweepExpired({ now: new Date(T0_MS + ENCOUNTER_TTL_MS - 1).toISOString() });
  assert.equal(before.ok, true, JSON.stringify(before));
  assert.deepEqual(before.expired, []);
  assert.equal(before.scanned, 1);
  assert.equal(before.replayed, false);
  assert.equal(w.repo.getEncounter(id).state, 'noticed');

  const atBoundary = w.encounter.sweepExpired({ now: TTL_AT });
  assert.equal(atBoundary.ok, true, JSON.stringify(atBoundary));
  assert.deepEqual(atBoundary.expired, [id]);
  assert.equal(atBoundary.scanned, 1);
  assert.equal(atBoundary.replayed, false);
  const expired = w.repo.getEncounter(id);
  assert.equal(expired.state, 'expired');
  assert.equal(expired.updatedAt, TTL_AT);

  const expiredAudit = audits(w.repo, { objectId: id, action: ENCOUNTER_SERVICE_AUDIT.EXPIRED });
  assert.equal(expiredAudit.length, 1);
  assert.equal(expiredAudit[0].objectType, 'am_encounter');
  assert.equal(expiredAudit[0].actor, 'provider');
  assert.equal(expiredAudit[0].policyVersion, 'associative-memory-v1.1-m0');

  const replay = w.encounter.sweepExpired({ now: TTL_AT });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.expired, [id]);
  assert.equal(audits(w.repo, { action: ENCOUNTER_SERVICE_AUDIT.EXPIRED }).length, 1);

  const later = w.encounter.sweepExpired({ now: '2027-04-03T09:00:00.000Z' });
  assert.equal(later.ok, true);
  assert.deepEqual(later.expired, []);
  assert.equal(later.scanned, 0);
  assert.equal(later.replayed, false);
  assert.equal(w.repo.getEncounter(id).state, 'expired');
});

test('spark TTL boundary: 1ms before ttlAt sparks; exactly at ttlAt expires with no question', (t) => {
  const w = makeWorld(t);
  const first = w.encounter.recordEncounter(recordRequest({ opKey: 'ttl-spark-record-a' }));
  const second = w.encounter.recordEncounter(recordRequest({ opKey: 'ttl-spark-record-b' }));

  w.setNow(new Date(T0_MS + ENCOUNTER_TTL_MS - 1).toISOString());
  const ok = w.encounter.sparkEncounter(sparkRequest(first.encounterId, { opKey: 'ttl-spark-a' }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.encounter.state, 'sparked');
  assert.equal(w.repo.findQuestions({}).length, 1);

  w.setNow(TTL_AT);
  const late = w.encounter.sparkEncounter(sparkRequest(second.encounterId, { opKey: 'ttl-spark-b' }));
  assert.equal(late.ok, false);
  assert.equal(late.code, ENCOUNTER_SERVICE_CODES.EXPIRED);
  assert.equal(late.encounter.state, 'expired');
  assert.equal(w.repo.getEncounter(second.encounterId).state, 'expired');
  assert.equal(w.repo.findQuestions({}).length, 1);
  assert.equal(
    audits(w.repo, { objectId: second.encounterId, action: ENCOUNTER_SERVICE_AUDIT.EXPIRED }).length,
    1,
  );

  // An expired encounter is terminal: a later, otherwise-valid attempt is NOT_NOTICED.
  w.setNow('2027-04-02T10:00:00.000Z');
  const retry = w.encounter.sparkEncounter(sparkRequest(second.encounterId, { opKey: 'ttl-spark-b-late' }));
  assert.equal(retry.ok, false);
  assert.equal(retry.code, ENCOUNTER_SERVICE_CODES.NOT_NOTICED);
  assert.equal(w.repo.findQuestions({}).length, 1);
});

test('sweep only expires noticed Encounters; sparked and ignored stay untouched', (t) => {
  const w = makeWorld(t);
  const toSpark = w.encounter.recordEncounter(recordRequest({ opKey: 'sweep-mixed-a' }));
  const toIgnore = w.encounter.recordEncounter(recordRequest({ opKey: 'sweep-mixed-b' }));
  const toExpire = w.encounter.recordEncounter(recordRequest({ opKey: 'sweep-mixed-c' }));

  w.setNow(new Date(T0_MS + ENCOUNTER_TTL_MS - 1).toISOString());
  const sparked = w.encounter.sparkEncounter(
    sparkRequest(toSpark.encounterId, { opKey: 'sweep-mixed-spark' }),
  );
  assert.equal(sparked.ok, true, JSON.stringify(sparked));
  const ignored = w.encounter.ignoreEncounter({
    opKey: 'sweep-mixed-ignore',
    encounterId: toIgnore.encounterId,
  });
  assert.equal(ignored.ok, true, JSON.stringify(ignored));
  assert.equal(ignored.encounter.state, 'ignored');

  w.setNow(TTL_AT);
  const swept = w.encounter.sweepExpired({ now: TTL_AT });
  assert.equal(swept.ok, true, JSON.stringify(swept));
  assert.deepEqual(swept.expired, [toExpire.encounterId]);
  assert.equal(w.repo.getEncounter(toSpark.encounterId).state, 'sparked');
  assert.equal(w.repo.getEncounter(toIgnore.encounterId).state, 'ignored');
  assert.equal(w.repo.getEncounter(toExpire.encounterId).state, 'expired');
  assert.equal(
    audits(w.repo, { objectId: toSpark.encounterId, action: ENCOUNTER_SERVICE_AUDIT.EXPIRED }).length,
    0,
  );
});

test('sweep idempotency: no-op scans add no receipt; explicit opKey replays and conflicts; bad ttlAt is isolated', (t) => {
  const w = makeWorld(t);
  const healthy = w.encounter.recordEncounter(recordRequest({ opKey: 'sweep-idem-record' }));
  const baseline = idempotencyCount(w.db);

  const noop = w.encounter.sweepExpired({ now: new Date(T0_MS + 1000).toISOString() });
  assert.equal(noop.ok, true);
  assert.deepEqual(noop.expired, []);
  assert.equal(noop.replayed, false);
  assert.equal(idempotencyCount(w.db), baseline, 'auto no-op sweep writes no am_idempotency row');

  const explicitNoop = w.encounter.sweepExpired({
    now: new Date(T0_MS + 2000).toISOString(),
    opKey: 'sweep-explicit-noop',
  });
  assert.equal(explicitNoop.ok, true);
  assert.equal(w.repo.getIdempotency('sweep-explicit-noop'), null);

  // A malformed ttlAt is isolated: the healthy due row still expires, the bad
  // row stays noticed and the result carries skipped/errors.
  const bad = {
    ...healthy.encounter,
    id: 'encounter-bad-ttl',
    ttlAt: 'not-a-time',
    createdAt: T0,
    updatedAt: T0,
  };
  w.repo.insertEncounter(bad);

  const swept = w.encounter.sweepExpired({ now: TTL_AT });
  assert.equal(swept.ok, true, JSON.stringify(swept));
  assert.deepEqual(swept.expired, [healthy.encounterId]);
  assert.deepEqual(swept.skipped, [bad.id]);
  assert.deepEqual(swept.errors, [{ encounterId: bad.id, code: 'INVALID', field: 'ttlAt' }]);
  assert.equal(swept.scanned, 2);
  assert.equal(w.repo.getEncounter(healthy.encounterId).state, 'expired');
  assert.equal(w.repo.getEncounter(bad.id).state, 'noticed');

  const replay = w.encounter.sweepExpired({ now: TTL_AT });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.expired, [healthy.encounterId]);
  assert.deepEqual(replay.skipped, [bad.id]);

  // Explicit opKey with a real change replays; the same key with another
  // payload is STALE (and never re-expires anything).
  const w2 = makeWorld(t);
  const fresh = w2.encounter.recordEncounter(recordRequest({ opKey: 'sweep-explicit-record' }));
  const changed = w2.encounter.sweepExpired({ now: TTL_AT, opKey: 'sweep-explicit-1' });
  assert.equal(changed.ok, true, JSON.stringify(changed));
  assert.deepEqual(changed.expired, [fresh.encounterId]);
  assert.equal(changed.replayed, false);
  const changedReplay = w2.encounter.sweepExpired({ now: TTL_AT, opKey: 'sweep-explicit-1' });
  assert.equal(changedReplay.replayed, true);
  const conflict = w2.encounter.sweepExpired({
    now: '2027-04-03T09:00:00.000Z',
    opKey: 'sweep-explicit-1',
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'STALE');
  assert.deepEqual(conflict.expired, []);
});

// ---------------------------------------------------------------------------
// sparkEncounter
// ---------------------------------------------------------------------------

test('sparkEncounter: curious=true + non-blank herWords creates one encounter-origin open question', (t) => {
  const w = makeWorld(t);
  const recorded = w.encounter.recordEncounter({
    ...recordRequest({ opKey: 'spark-success-record' }),
    contextSnippet: '上下文只作 cue',
  });
  const request = sparkRequest(recorded.encounterId, {
    opKey: 'spark-success',
    herWords: '这只虫为什么发亮？我想知道。',
    whyNow: '看到窗台上发亮的虫',
    whyInteresting: '它为什么发亮',
    gap: { known: ['它很小'], missing: '它为什么发亮', guesses: ['也许有荧光'] },
  });
  const result = w.encounter.sparkEncounter(request);

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.replayed, false);
  assert.equal(result.encounterId, recorded.encounterId);
  assert.equal(result.deduped, false);
  assert.equal(result.encounter.state, 'sparked');
  assert.equal(w.repo.getEncounter(recorded.encounterId).state, 'sparked');

  assert.equal(typeof result.questionId, 'string');
  assert.equal(result.question.id, result.questionId);
  assert.equal(result.question.origin, 'encounter');
  assert.equal(result.question.originRef, recorded.encounterId);
  assert.equal(result.question.originEncounterId, recorded.encounterId);
  assert.equal(result.question.state, 'open');
  assert.equal(result.question.herWords, request.herWords);
  assert.equal(result.question.whyNow, request.whyNow);
  assert.deepEqual(result.question.gap, {
    known: ['它很小'],
    missing: '它为什么发亮',
    guesses: ['也许有荧光'],
  });
  assert.equal(result.question.interestId, result.interestId);
  assert.equal(result.interest.id, result.interestId);
  assert.equal(result.interest.state, 'open');
  assert.equal(result.interest.herWords, request.herWords);
  assert.equal(result.interest.whyInteresting, '它为什么发亮');

  const sparkAudit = audits(w.repo, {
    objectId: recorded.encounterId,
    action: ENCOUNTER_SERVICE_AUDIT.SPARKED,
  });
  assert.equal(sparkAudit.length, 1);
  assert.equal(sparkAudit[0].actor, 'her');
  assert.match(sparkAudit[0].note, new RegExp(`questionId=${result.questionId}`));
  assert.equal(
    audits(w.repo, { objectId: result.questionId, action: 'question_opened' }).length,
    1,
  );
  // Encounter notice + spark = two encounter audits for this row.
  assert.equal(audits(w.repo, { objectId: recorded.encounterId }).length, 2);

  // Only Interest + Question appear. No long-term MemoryRecord, Evidence,
  // Inquiry or Touch exists (no touch / no search / no Evidence promotion).
  assert.deepEqual(sideTableCounts(w.repo), {
    records: 0,
    touches: 0,
    evidence: 0,
    inquiries: 0,
    questions: 1,
    interests: 1,
    appraisals: 0,
  });

  const replay = w.encounter.sparkEncounter({ ...request });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.questionId, result.questionId);
  assert.equal(replay.encounter.state, 'sparked');
  assert.equal(w.repo.findQuestions({}).length, 1);
  assert.equal(w.repo.findInterests({}).length, 1);

  const second = w.encounter.sparkEncounter(sparkRequest(recorded.encounterId, { opKey: 'spark-again' }));
  assert.equal(second.ok, false);
  assert.equal(second.code, ENCOUNTER_SERVICE_CODES.NOT_NOTICED);
  assert.equal(w.repo.findQuestions({}).length, 1);
});

test('spark requires curious===true and non-blank herWords; failures persist ignored and cannot revive', (t) => {
  const w = makeWorld(t);
  const cases = [
    { label: 'curious=false', patch: (r) => { r.curious = false; }, code: 'NOT_CURIOUS' },
    { label: 'curious missing', patch: (r) => { delete r.curious; }, code: 'NOT_CURIOUS' },
    { label: 'herWords blank', patch: (r) => { r.herWords = '   '; }, code: 'NO_HER_WORDS' },
    { label: 'herWords missing', patch: (r) => { delete r.herWords; }, code: 'NO_HER_WORDS' },
  ];
  const ids = [];
  for (const { label, patch, code } of cases) {
    const recorded = w.encounter.recordEncounter(recordRequest({ opKey: `gate-record-${label}` }));
    ids.push(recorded.encounterId);
    const request = sparkRequest(recorded.encounterId, { opKey: `gate-spark-${label}` });
    patch(request);
    const result = w.encounter.sparkEncounter(request);
    assert.equal(result.ok, false, label);
    assert.equal(result.code, code, label);
    assert.equal(result.encounter.state, 'ignored', label);
    assert.equal(w.repo.getEncounter(recorded.encounterId).state, 'ignored', label);
  }
  assert.equal(w.repo.findQuestions({}).length, 0);
  assert.equal(w.repo.findInterests({}).length, 0);
  assert.equal(audits(w.repo, { action: ENCOUNTER_SERVICE_AUDIT.IGNORED }).length, 4);
  assertNoLongTermSideEffects(w.repo);

  // ignored is terminal: a later fully valid spark attempt is NOT_NOTICED.
  const revived = w.encounter.sparkEncounter(
    sparkRequest(ids[0], { opKey: 'gate-revive-attempt' }),
  );
  assert.equal(revived.ok, false);
  assert.equal(revived.code, ENCOUNTER_SERVICE_CODES.NOT_NOTICED);
  assert.equal(w.repo.getEncounter(ids[0]).state, 'ignored');
  assert.equal(w.repo.findQuestions({}).length, 0);
});

test('spark passes open_question field validation through: missing whyNow/gap is INVALID and leaves the encounter noticed', (t) => {
  const w = makeWorld(t);
  const recorded = w.encounter.recordEncounter(recordRequest({ opKey: 'spark-invalid-record' }));

  const noWhy = sparkRequest(recorded.encounterId, { opKey: 'spark-invalid-why' });
  delete noWhy.whyNow;
  const a = w.encounter.sparkEncounter(noWhy);
  assert.equal(a.ok, false);
  assert.equal(a.code, 'INVALID');
  assert.equal(w.repo.getEncounter(recorded.encounterId).state, 'noticed');
  assert.equal(w.repo.findQuestions({}).length, 0);

  const noGap = sparkRequest(recorded.encounterId, { opKey: 'spark-invalid-gap' });
  delete noGap.gap;
  const b = w.encounter.sparkEncounter(noGap);
  assert.equal(b.ok, false);
  assert.equal(b.code, 'INVALID');
  assert.equal(w.repo.getEncounter(recorded.encounterId).state, 'noticed');
  assert.equal(w.repo.findQuestions({}).length, 0);

  const ok = w.encounter.sparkEncounter(sparkRequest(recorded.encounterId, { opKey: 'spark-after-invalid' }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.encounter.state, 'sparked');
  assert.equal(w.repo.findQuestions({}).length, 1);
});

// ---------------------------------------------------------------------------
// daily cap
// ---------------------------------------------------------------------------

test('daily cap: a second encounter spark in the same UTC day is refused, a new day may spark again', (t) => {
  const day1 = '2027-05-01T23:30:00.000Z';
  const day2 = '2027-05-02T00:00:00.000Z';
  const w = makeWorld(t, day1);
  const a = w.encounter.recordEncounter(recordRequest({ opKey: 'cap-record-a' }));
  const b = w.encounter.recordEncounter(recordRequest({ opKey: 'cap-record-b' }));

  const first = w.encounter.sparkEncounter(sparkRequest(a.encounterId, {
    opKey: 'cap-spark-a',
    herWords: '第一只虫是什么',
  }));
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(w.repo.findQuestions({}).length, 1);

  const second = w.encounter.sparkEncounter(sparkRequest(b.encounterId, {
    opKey: 'cap-spark-b-day1',
    herWords: '第二只虫是什么',
  }));
  assert.equal(second.ok, false);
  assert.equal(second.code, ENCOUNTER_SERVICE_CODES.DAILY_LIMIT);
  assert.equal(w.repo.getEncounter(b.encounterId).state, 'noticed');
  assert.equal(w.repo.findQuestions({}).length, 1);
  assert.equal(
    audits(w.repo, { objectId: b.encounterId, action: ENCOUNTER_SERVICE_AUDIT.REJECTED }).length,
    1,
  );

  // Exactly at the next UTC midnight (b is still well before its 24h TTL).
  w.setNow(day2);
  const nextDay = w.encounter.sparkEncounter(sparkRequest(b.encounterId, {
    opKey: 'cap-spark-b-day2',
    herWords: '第二只虫是什么',
  }));
  assert.equal(nextDay.ok, true, JSON.stringify(nextDay));
  assert.equal(nextDay.encounter.state, 'sparked');
  assert.equal(w.repo.findQuestions({}).length, 2);
  assert.deepEqual(
    w.repo.findQuestions({ origin: 'encounter' }).map((q) => q.originRef).sort(),
    [a.encounterId, b.encounterId].sort(),
  );

  // The new day's allowance is now used too.
  const c = w.encounter.recordEncounter(recordRequest({ opKey: 'cap-record-c' }));
  const third = w.encounter.sparkEncounter(sparkRequest(c.encounterId, {
    opKey: 'cap-spark-c-day2',
    herWords: '第三只虫是什么',
  }));
  assert.equal(third.ok, false);
  assert.equal(third.code, ENCOUNTER_SERVICE_CODES.DAILY_LIMIT);
  assert.equal(w.repo.findQuestions({}).length, 2);
});

test('daily cap counts encounter-origin questions created directly through writeService.openQuestion', (t) => {
  const w = makeWorld(t);
  const a = w.encounter.recordEncounter(recordRequest({ opKey: 'cap-direct-record-a' }));
  const direct = w.write.openQuestion({
    opKey: 'cap-direct-open',
    herWords: '直接开的题',
    whyNow: '直接问',
    gap: { missing: '缺的那块' },
    curious: true,
    origin: 'encounter',
    originEncounterId: a.encounterId,
  });
  assert.equal(direct.ok, true, JSON.stringify(direct));
  assert.equal(w.repo.getEncounter(a.encounterId).state, 'sparked');
  assert.equal(w.repo.findQuestions({ origin: 'encounter' }).length, 1);

  const b = w.encounter.recordEncounter(recordRequest({ opKey: 'cap-direct-record-b' }));
  const refused = w.encounter.sparkEncounter(
    sparkRequest(b.encounterId, { opKey: 'cap-direct-spark-b', herWords: '下一题' }),
  );
  assert.equal(refused.ok, false);
  assert.equal(refused.code, ENCOUNTER_SERVICE_CODES.DAILY_LIMIT);
  assert.equal(w.repo.getEncounter(b.encounterId).state, 'noticed');
  assert.equal(w.repo.findQuestions({}).length, 1);
});

test('a deduped spark still consumes the daily allowance (audit-backed) and reuses the live question', (t) => {
  const w = makeWorld(t);
  const seed = w.write.openQuestion({
    opKey: 'cap-dedupe-seed',
    herWords: '同一个问题',
    whyNow: '之前问过',
    whyInteresting: '同一个为什么',
    gap: { missing: '同一个缺口' },
  });
  assert.equal(seed.ok, true, JSON.stringify(seed));
  const a = w.encounter.recordEncounter(recordRequest({ opKey: 'cap-dedupe-record-a' }));

  const deduped = w.encounter.sparkEncounter(sparkRequest(a.encounterId, {
    opKey: 'cap-dedupe-spark-a',
    herWords: '同一个问题',
    whyInteresting: '同一个为什么',
    whyNow: '又遇见了',
    gap: { missing: '同一个缺口' },
  }));
  assert.equal(deduped.ok, true, JSON.stringify(deduped));
  assert.equal(deduped.deduped, true);
  assert.equal(deduped.questionId, seed.questionId);
  assert.equal(deduped.encounter.state, 'sparked');
  assert.equal(w.repo.findQuestions({}).length, 1);
  assert.equal(
    audits(w.repo, { objectId: a.encounterId, action: ENCOUNTER_SERVICE_AUDIT.SPARKED }).length,
    1,
  );

  // A deduped spark created no new question row; the spark audit still uses
  // up the day. A second encounter spark is refused.
  const b = w.encounter.recordEncounter(recordRequest({ opKey: 'cap-dedupe-record-b' }));
  const refused = w.encounter.sparkEncounter(
    sparkRequest(b.encounterId, { opKey: 'cap-dedupe-spark-b', herWords: '另一个问题' }),
  );
  assert.equal(refused.ok, false);
  assert.equal(refused.code, ENCOUNTER_SERVICE_CODES.DAILY_LIMIT);
  assert.equal(w.repo.findQuestions({}).length, 1);
});

// ---------------------------------------------------------------------------
// ignored transition & side-effect isolation
// ---------------------------------------------------------------------------

test('ignoreEncounter moves noticed to ignored (idempotent), refuses terminal states and lets TTL win', (t) => {
  const w = makeWorld(t);
  const a = w.encounter.recordEncounter(recordRequest({ opKey: 'ignore-record-a' }));
  const ignored = w.encounter.ignoreEncounter({ opKey: 'ignore-a', encounterId: a.encounterId });
  assert.equal(ignored.ok, true, JSON.stringify(ignored));
  assert.equal(ignored.encounter.state, 'ignored');
  assert.equal(ignored.replayed, false);
  assert.equal(audits(w.repo, { objectId: a.encounterId, action: ENCOUNTER_SERVICE_AUDIT.IGNORED }).length, 1);

  const replay = w.encounter.ignoreEncounter({ opKey: 'ignore-a', encounterId: a.encounterId });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.encounter.state, 'ignored');

  const again = w.encounter.ignoreEncounter({ opKey: 'ignore-a-again', encounterId: a.encounterId });
  assert.equal(again.ok, false);
  assert.equal(again.code, ENCOUNTER_SERVICE_CODES.NOT_NOTICED);
  assert.equal(audits(w.repo, { objectId: a.encounterId, action: ENCOUNTER_SERVICE_AUDIT.IGNORED }).length, 1);

  const b = w.encounter.recordEncounter(recordRequest({ opKey: 'ignore-record-b' }));
  w.setNow(TTL_AT);
  const expired = w.encounter.ignoreEncounter({ opKey: 'ignore-b', encounterId: b.encounterId });
  assert.equal(expired.ok, false);
  assert.equal(expired.code, ENCOUNTER_SERVICE_CODES.EXPIRED);
  assert.equal(expired.encounter.state, 'expired');
  assert.equal(w.repo.getEncounter(b.encounterId).state, 'expired');
  assert.equal(w.repo.findQuestions({}).length, 0);
});

test('encounter writes never create a MemoryRecord/Evidence/Touch and leave existing records untouched', (t) => {
  const w = makeWorld(t);
  const existing = newCuriosityRecord({
    id: 'rec-existing',
    now: T0,
    gist: '一条旧记忆',
    herWords: '一句旧的话',
  });
  delete existing.evidenceIds;
  w.repo.insertRecord(existing);
  const before = JSON.stringify(w.repo.getRecord('rec-existing'));

  const a = w.encounter.recordEncounter(recordRequest({ opKey: 'side-record-a' }));
  const b = w.encounter.recordEncounter(recordRequest({ opKey: 'side-record-b' }));
  const sparked = w.encounter.sparkEncounter(
    sparkRequest(a.encounterId, { opKey: 'side-spark-a', herWords: '与旧记忆无关的问题' }),
  );
  assert.equal(sparked.ok, true, JSON.stringify(sparked));
  w.setNow(TTL_AT);
  const swept = w.encounter.sweepExpired({ now: TTL_AT });
  assert.equal(swept.ok, true);
  assert.deepEqual(swept.expired, [b.encounterId]);

  assert.equal(JSON.stringify(w.repo.getRecord('rec-existing')), before);
  assert.equal(w.repo.getRecord('rec-existing').lastTouchedAt, T0);
  assert.equal(w.repo.getRecord('rec-existing').touchCount, 0);
  assert.equal(w.repo.getRecord('rec-existing').curiosityState, 'fresh');
  assert.deepEqual(w.repo.listRecordEvidence('rec-existing'), []);

  assert.equal(w.repo.findRecords({}).length, 1);
  assert.equal(w.repo.findTouches({}).length, 0);
  assert.equal(w.repo.findEvidence({}).length, 0);
  assert.equal(w.repo.findInquiries({}).length, 0);
  assert.equal(w.repo.findAppraisals({}).length, 0);
});

// ---------------------------------------------------------------------------
// provider / handle gated entries
// ---------------------------------------------------------------------------

test('provider handle: record_encounter is Session-Gate-checked, offers aliases and refuses global pause/release', (t) => {
  const w = makeProviderWorld(t);
  const { handle, repo } = w;

  assert.equal(typeof handle.internal.record_encounter, 'function');
  assert.equal(typeof handle.internal.recordEncounter, 'function');
  assert.equal(typeof handle.internal.encounter.record_encounter, 'function');
  assert.equal(typeof handle.internal.encounter.spark, 'function');
  assert.equal(typeof handle.internal.encounter.ignore, 'function');
  assert.equal(typeof handle.internal.maintenance.sweepEncounters, 'function');
  assert.equal(typeof w.provider.runEncounterMaintenance, 'function');

  // Not bound yet (context alone is not enough).
  const unbound = handle.internal.record_encounter({
    ...SCOPE,
    ...recordRequest({ opKey: 'handle-record-unbound' }),
  });
  assert.equal(unbound.ok, false);
  assert.equal(unbound.code, 'NOT_OWNER');
  assert.equal(repo.findEncounters({}).length, 0);

  bindDesk(handle);

  const flat = handle.internal.record_encounter({
    ...SCOPE,
    ...recordRequest({ opKey: 'handle-record-flat' }),
  });
  assert.equal(flat.ok, true, JSON.stringify(flat));
  assert.equal(flat.encounter.state, 'noticed');
  assert.equal(repo.findEncounters({}).length, 1);

  const nested = handle.internal.encounter.recordEncounter({
    ...SCOPE,
    request: recordRequest({ opKey: 'handle-record-nested' }),
  });
  assert.equal(nested.ok, true, JSON.stringify(nested));
  assert.equal(repo.findEncounters({}).length, 2);

  // A non-owner:desk context is refused by the Session Gate before any write.
  const wrongChannel = handle.internal.record_encounter({
    sessionId: 'desk-1',
    context: { channelId: 'group:g1' },
    ...recordRequest({ opKey: 'handle-record-wrong-channel' }),
  });
  assert.equal(wrongChannel.ok, false);
  assert.equal(wrongChannel.code, 'NOT_OWNER');
  assert.equal(repo.findEncounters({}).length, 2);

  repo.setMeta('control.global_paused', '1');
  const paused = handle.internal.record_encounter({
    ...SCOPE,
    ...recordRequest({ opKey: 'handle-record-global-paused' }),
  });
  assert.equal(paused.ok, false);
  assert.equal(paused.code, 'NOT_OWNER');
  assert.equal(paused.reason, 'global-paused');
  assert.equal(repo.findEncounters({}).length, 2);
  repo.setMeta('control.global_paused', '0');

  handle.releaseSession('desk-1');
  const released = handle.internal.record_encounter({
    ...SCOPE,
    ...recordRequest({ opKey: 'handle-record-released' }),
  });
  assert.equal(released.ok, false);
  assert.equal(released.code, 'NOT_OWNER');
  assert.equal(repo.findEncounters({}).length, 2);
});

test('provider handle: spark is gated and never schedules the indexer; sweep via maintenance/provider is gated', async (t) => {
  const spy = {
    catchUps: 0,
    searches: 0,
    catchUp() {
      this.catchUps += 1;
      return { ok: true, indexed: [], removed: [], pending: null };
    },
    search() {
      this.searches += 1;
      return { ok: true, hits: [] };
    },
  };
  const w = makeProviderWorld(t, { indexer: spy });
  const { handle, repo, provider } = w;
  bindDesk(handle);

  const a = handle.internal.record_encounter({
    ...SCOPE,
    ...recordRequest({ opKey: 'h-spark-record-a' }),
  });
  assert.equal(a.ok, true, JSON.stringify(a));
  const b = handle.internal.record_encounter({
    ...SCOPE,
    ...recordRequest({ opKey: 'h-spark-record-b' }),
  });
  assert.equal(b.ok, true, JSON.stringify(b));

  const spark = handle.internal.encounter.spark({
    ...SCOPE,
    ...sparkRequest(a.encounterId, { opKey: 'h-spark-a', herWords: '这只虫为什么发亮' }),
  });
  assert.equal(spark.ok, true, JSON.stringify(spark));
  assert.equal(spark.question.origin, 'encounter');
  assert.equal(spark.encounter.state, 'sparked');
  assert.equal(repo.findQuestions({}).length, 1);
  assert.equal(repo.findRecords({}).length, 0);
  assert.equal(repo.findTouches({}).length, 0);

  await handle.internal.index.whenIdle();
  assert.equal(spy.catchUps, 0, 'record/spark never schedule a post-commit index catch-up');
  assert.equal(handle.internal.index.schedulerStats(SCOPE).runs, 0);

  w.setNow(TTL_AT);
  const swept = handle.internal.maintenance.runEncounterSweep({ now: TTL_AT });
  assert.equal(swept.ok, true, JSON.stringify(swept));
  assert.deepEqual(swept.expired, [b.encounterId]);
  await handle.internal.index.whenIdle();
  assert.equal(spy.catchUps, 0, 'the TTL sweep does not schedule indexing');

  const viaProvider = provider.runEncounterMaintenance({ now: '2027-04-03T09:00:00.000Z' });
  assert.equal(viaProvider.ok, true, JSON.stringify(viaProvider));
  assert.deepEqual(viaProvider.expired, []);

  repo.setMeta('control.global_paused', '1');
  const paused = handle.internal.maintenance.runEncounterSweep({ now: '2027-04-03T09:00:00.000Z' });
  assert.equal(paused.ok, false);
  assert.equal(paused.code, 'NOT_OWNER');
  assert.equal(paused.reason, 'global-paused');
  repo.setMeta('control.global_paused', '0');

  handle.releaseSession('desk-1');
  const released = handle.internal.maintenance.runEncounterSweep({ now: '2027-04-03T09:00:00.000Z' });
  assert.equal(released.ok, false);
  assert.equal(released.code, 'NOT_OWNER');

  const disabledSpark = handle.internal.encounter.spark({
    ...SCOPE,
    ...sparkRequest(a.encounterId, { opKey: 'h-spark-released' }),
  });
  assert.equal(disabledSpark.ok, false);
  assert.equal(disabledSpark.code, 'NOT_OWNER');
});

test('provider maintenance sweep refuses unbound/disabled/paused handles and does nothing without authorization', (t) => {
  const w = makeProviderWorld(t);
  const { handle, repo, flags } = w;
  const recorded = w.encounter.recordEncounter(recordRequest({ opKey: 'maint-denied-record' }));

  const unbound = handle.internal.maintenance.runEncounterSweep({ now: TTL_AT });
  assert.equal(unbound.ok, false);
  assert.equal(unbound.code, 'NOT_OWNER');
  assert.equal(repo.getEncounter(recorded.encounterId).state, 'noticed');
  assert.equal(audits(repo, { action: ENCOUNTER_SERVICE_AUDIT.EXPIRED }).length, 0);

  bindDesk(handle);
  flags.enabled = false;
  const disabled = handle.internal.maintenance.runEncounterSweep({ now: TTL_AT });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.code, 'NOT_OWNER');
  flags.enabled = true;
  flags.paused = true;
  const paused = handle.internal.maintenance.runEncounterSweep({ now: TTL_AT });
  assert.equal(paused.ok, false);
  assert.equal(paused.code, 'NOT_OWNER');
  flags.paused = false;

  assert.equal(repo.getEncounter(recorded.encounterId).state, 'noticed');
  const allowed = handle.internal.maintenance.runEncounterSweep({ ...SCOPE, now: TTL_AT });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.deepEqual(allowed.expired, [recorded.encounterId]);
});

// ---------------------------------------------------------------------------
// R6 fixes: the daily cap must cover every origin='encounter' entrance; the
// ttlMs / encounterTtlMs options must really change the TTL.
// ---------------------------------------------------------------------------

test('writeService.openQuestion shares the UTC-day cap with encounter spark; next day allows again', (t) => {
  const w = makeWorld(t);
  const a = w.encounter.recordEncounter(recordRequest({ opKey: 'wgate-record-a' }));
  const b = w.encounter.recordEncounter(recordRequest({ opKey: 'wgate-record-b' }));
  const c = w.encounter.recordEncounter(recordRequest({ opKey: 'wgate-record-c' }));

  const direct = w.write.openQuestion({
    opKey: 'wgate-direct-a',
    herWords: '直接开的第一题',
    whyNow: '看见 A',
    gap: { missing: 'A 的缺口' },
    curious: true,
    origin: 'encounter',
    originEncounterId: a.encounterId,
  });
  assert.equal(direct.ok, true, JSON.stringify(direct));
  assert.equal(w.repo.getEncounter(a.encounterId).state, 'sparked');
  assert.equal(
    audits(w.repo, { objectId: a.encounterId, action: ENCOUNTER_SERVICE_AUDIT.SPARKED }).length,
    1,
  );

  const directSecond = w.write.openQuestion({
    opKey: 'wgate-direct-b',
    herWords: '直接开的第二题',
    whyNow: '看见 B',
    gap: { missing: 'B 的缺口' },
    curious: true,
    origin: 'encounter',
    originEncounterId: b.encounterId,
  });
  assert.equal(directSecond.ok, false);
  assert.equal(directSecond.code, 'DAILY_LIMIT');
  assert.equal(w.repo.getEncounter(b.encounterId).state, 'noticed');
  assert.equal(w.repo.findQuestions({}).length, 1);

  const viaSpark = w.encounter.sparkEncounter(
    sparkRequest(c.encounterId, { opKey: 'wgate-spark-c', herWords: '第三题' }),
  );
  assert.equal(viaSpark.ok, false);
  assert.equal(viaSpark.code, ENCOUNTER_SERVICE_CODES.DAILY_LIMIT);
  assert.equal(w.repo.findQuestions({}).length, 1);

  // Cross UTC midnight: the same write path can open one encounter question.
  w.setNow('2027-04-02T00:00:00.000Z');
  const nextDay = w.write.openQuestion({
    opKey: 'wgate-direct-b-day2',
    herWords: '直接开的第二题',
    whyNow: '看见 B',
    gap: { missing: 'B 的缺口' },
    curious: true,
    origin: 'encounter',
    originEncounterId: b.encounterId,
  });
  assert.equal(nextDay.ok, true, JSON.stringify(nextDay));
  assert.equal(w.repo.findQuestions({}).length, 2);
  const sparkAgain = w.encounter.sparkEncounter(
    sparkRequest(c.encounterId, { opKey: 'wgate-spark-c-day2', herWords: '第三题' }),
  );
  assert.equal(sparkAgain.ok, false);
  assert.equal(sparkAgain.code, ENCOUNTER_SERVICE_CODES.DAILY_LIMIT);
  assert.equal(w.repo.findQuestions({}).length, 2);
});

test('daily cap cannot be bypassed with a missing or forged encounter reference', (t) => {
  const w = makeWorld(t);
  const a = w.encounter.recordEncounter(recordRequest({ opKey: 'forge-record-a' }));
  const b = w.encounter.recordEncounter(recordRequest({ opKey: 'forge-record-b' }));
  const first = w.write.openQuestion({
    opKey: 'forge-open-a',
    herWords: '已用掉的一题',
    whyNow: '看见 A',
    gap: { missing: 'A 的缺口' },
    curious: true,
    origin: 'encounter',
    originEncounterId: a.encounterId,
  });
  assert.equal(first.ok, true, JSON.stringify(first));

  const base = {
    herWords: '伪造的题',
    whyNow: '看到什么就想问什么',
    gap: { missing: '说不清的缺口' },
    curious: true,
    origin: 'encounter',
  };
  const missingRef = w.write.openQuestion({ ...base, opKey: 'forge-open-missing' });
  assert.equal(missingRef.ok, false);
  assert.equal(missingRef.code, 'INVALID');

  const unknownRef = w.write.openQuestion({
    ...base,
    opKey: 'forge-open-unknown',
    originEncounterId: 'encounter-forged',
  });
  assert.equal(unknownRef.ok, false);
  assert.equal(unknownRef.code, 'INVALID');

  const mismatchedRef = w.write.openQuestion({
    ...base,
    opKey: 'forge-open-mismatch',
    originEncounterId: b.encounterId,
    originRef: 'another-encounter',
  });
  assert.equal(mismatchedRef.ok, false);
  assert.equal(mismatchedRef.code, 'INVALID');

  assert.equal(w.repo.findQuestions({}).length, 1);
  assert.equal(w.repo.getEncounter(b.encounterId).state, 'noticed');

  // After the forged attempts, the valid same-day attempt still hits the
  // same gate (not INVALID): the cap is shared, not bypassed.
  const stillCapped = w.write.openQuestion({
    ...base,
    opKey: 'forge-open-valid-b',
    originEncounterId: b.encounterId,
  });
  assert.equal(stillCapped.ok, false);
  assert.equal(stillCapped.code, 'DAILY_LIMIT');
  assert.equal(w.repo.findQuestions({}).length, 1);
});

test('a deduped direct writeService encounter open also uses the one-per-day allowance', (t) => {
  const w = makeWorld(t);
  const seed = w.write.openQuestion({
    opKey: 'wdedupe-seed',
    herWords: '重复的问题',
    whyNow: '先前问过',
    whyInteresting: '同一个为什么',
    gap: { missing: '同一个缺口' },
  });
  assert.equal(seed.ok, true, JSON.stringify(seed));
  const a = w.encounter.recordEncounter(recordRequest({ opKey: 'wdedupe-record-a' }));
  const b = w.encounter.recordEncounter(recordRequest({ opKey: 'wdedupe-record-b' }));

  const deduped = w.write.openQuestion({
    opKey: 'wdedupe-open-a',
    herWords: '重复的问题',
    whyNow: '又遇见',
    whyInteresting: '同一个为什么',
    gap: { missing: '同一个缺口' },
    curious: true,
    origin: 'encounter',
    originEncounterId: a.encounterId,
  });
  assert.equal(deduped.ok, true, JSON.stringify(deduped));
  assert.equal(deduped.deduped, true);
  assert.equal(deduped.questionId, seed.questionId);
  assert.equal(w.repo.getEncounter(a.encounterId).state, 'sparked');
  assert.equal(
    audits(w.repo, { objectId: a.encounterId, action: ENCOUNTER_SERVICE_AUDIT.SPARKED }).length,
    1,
  );

  const next = w.write.openQuestion({
    opKey: 'wdedupe-open-b',
    herWords: '另一个问题',
    whyNow: '又遇见',
    gap: { missing: '另一个缺口' },
    curious: true,
    origin: 'encounter',
    originEncounterId: b.encounterId,
  });
  assert.equal(next.ok, false);
  assert.equal(next.code, 'DAILY_LIMIT');
  assert.equal(w.repo.findQuestions({}).length, 1);
});

test('handle.write open_question and handle.internal.open_question share the same daily gate', (t) => {
  const w = makeProviderWorld(t, { indexer: null });
  const { handle, repo } = w;
  bindDesk(handle);
  const a = w.encounter.recordEncounter(recordRequest({ opKey: 'hgate-record-a' }));
  const b = w.encounter.recordEncounter(recordRequest({ opKey: 'hgate-record-b' }));
  const c = w.encounter.recordEncounter(recordRequest({ opKey: 'hgate-record-c' }));

  const first = handle.write({
    ...SCOPE,
    action: 'open_question',
    request: {
      opKey: 'hgate-open-a',
      herWords: 'handle 里的第一题',
      whyNow: '看到 A',
      gap: { missing: 'A 的缺口' },
      curious: true,
      origin: 'encounter',
      originEncounterId: a.encounterId,
    },
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(repo.getEncounter(a.encounterId).state, 'sparked');

  const second = handle.write({
    ...SCOPE,
    action: 'open_question',
    request: {
      opKey: 'hgate-open-b',
      herWords: 'handle 里的第二题',
      whyNow: '看到 B',
      gap: { missing: 'B 的缺口' },
      curious: true,
      origin: 'encounter',
      originEncounterId: b.encounterId,
    },
  });
  assert.equal(second.ok, false);
  assert.equal(second.code, 'DAILY_LIMIT');
  assert.equal(repo.getEncounter(b.encounterId).state, 'noticed');

  const viaInternal = handle.internal.open_question({
    ...SCOPE,
    opKey: 'hgate-open-c',
    herWords: '内部入口的第三题',
    whyNow: '看到 C',
    gap: { missing: 'C 的缺口' },
    curious: true,
    origin: 'encounter',
    originEncounterId: c.encounterId,
  });
  assert.equal(viaInternal.ok, false);
  assert.equal(viaInternal.code, 'DAILY_LIMIT');
  assert.equal(repo.findQuestions({}).length, 1);

  w.setNow('2027-04-02T00:00:00.000Z');
  const nextDay = handle.write({
    ...SCOPE,
    action: 'open_question',
    request: {
      opKey: 'hgate-open-b-day2',
      herWords: 'handle 里的第二题',
      whyNow: '看到 B',
      gap: { missing: 'B 的缺口' },
      curious: true,
      origin: 'encounter',
      originEncounterId: b.encounterId,
    },
  });
  assert.equal(nextDay.ok, true, JSON.stringify(nextDay));
  assert.equal(repo.findQuestions({}).length, 2);
});

test('ttlMs is applied (core + service) and custom TTL controls sweep and spark boundaries', (t) => {
  const w = makeWorld(t);
  const coreTtl = createEncounter({
    id: 'core-ttl',
    now: T0,
    sourceKind: 'world_look',
    sourceRef: 'core:ttl',
    observedCue: '核心 TTL 选项',
    ttlMs: 2500,
  });
  assert.equal(coreTtl.ttlAt, new Date(T0_MS + 2500).toISOString());
  assert.throws(
    () => createEncounter({
      id: 'core-ttl-bad',
      now: T0,
      sourceKind: 'world_look',
      sourceRef: 'core:ttl',
      observedCue: '核心 TTL 非法',
      ttlMs: 0,
    }),
    (error) => error?.code === 'INVALID',
  );

  const quick = createEncounterService({
    store: w.repo,
    writeService: w.write,
    now: () => w.clock.now,
    newId: w.newId,
    ttlMs: 1000,
  });
  assert.equal(quick.ttlMs, 1000);
  const recorded = quick.recordEncounter(recordRequest({ opKey: 'ttlms-record' }));
  assert.equal(recorded.ok, true, JSON.stringify(recorded));
  assert.equal(recorded.encounter.ttlAt, new Date(T0_MS + 1000).toISOString());

  const before = quick.sweepExpired({ now: new Date(T0_MS + 999).toISOString() });
  assert.deepEqual(before.expired, []);
  const atBoundary = quick.sweepExpired({ now: new Date(T0_MS + 1000).toISOString() });
  assert.deepEqual(atBoundary.expired, [recorded.encounterId]);

  const second = quick.recordEncounter(recordRequest({ opKey: 'ttlms-record-2' }));
  assert.equal(second.ok, true, JSON.stringify(second));
  w.setNow(new Date(T0_MS + 1000).toISOString());
  const late = quick.sparkEncounter(
    sparkRequest(second.encounterId, { opKey: 'ttlms-spark-late' }),
  );
  assert.equal(late.ok, false);
  assert.equal(late.code, ENCOUNTER_SERVICE_CODES.EXPIRED);
  assert.equal(late.encounter.state, 'expired');

  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '1000', null]) {
    assert.throws(
      () => createEncounterService({
        store: w.repo,
        writeService: w.write,
        now: () => w.clock.now,
        newId: w.newId,
        ttlMs: bad,
      }),
      TypeError,
      `ttlMs=${String(bad)} must be rejected`,
    );
  }
});

test('provider encounterTtlMs reaches the encounter service TTL; invalid values are rejected', (t) => {
  const w = makeProviderWorld(t, { encounterTtlMs: 1000, indexer: null });
  assert.equal(w.provider.encounterService.ttlMs, 1000);
  bindDesk(w.handle);
  const rec = w.handle.internal.record_encounter({
    ...SCOPE,
    ...recordRequest({ opKey: 'prov-ttlms-record' }),
  });
  assert.equal(rec.ok, true, JSON.stringify(rec));
  assert.equal(rec.encounter.ttlAt, new Date(T0_MS + 1000).toISOString());

  assert.throws(() => makeProviderWorld(t, { encounterTtlMs: 0 }), TypeError);
});

// ---------------------------------------------------------------------------
// Re-review fix: curious===true is a precondition for EVERY origin='encounter'
// open_question entrance (writeService / handle.write / internal), and
// herWords must stay non-blank.
// ---------------------------------------------------------------------------

test('writeService.openQuestion: origin=encounter requires curious===true and non-blank herWords; refusals do not use the day', (t) => {
  const w = makeWorld(t);
  const a = w.encounter.recordEncounter(recordRequest({ opKey: 'curious-gate-record-a' }));
  const b = w.encounter.recordEncounter(recordRequest({ opKey: 'curious-gate-record-b' }));

  const base = {
    herWords: '好奇才问的题',
    whyNow: '看见就好奇',
    gap: { missing: '好奇的缺口' },
    origin: 'encounter',
    originEncounterId: a.encounterId,
  };
  const noCurious = w.write.openQuestion({ ...base, opKey: 'curious-gate-missing' });
  assert.equal(noCurious.ok, false);
  assert.equal(noCurious.code, 'NOT_CURIOUS');
  const falseCurious = w.write.openQuestion({
    ...base,
    opKey: 'curious-gate-false',
    curious: false,
  });
  assert.equal(falseCurious.ok, false);
  assert.equal(falseCurious.code, 'NOT_CURIOUS');
  const truthyCurious = w.write.openQuestion({
    ...base,
    opKey: 'curious-gate-truthy',
    curious: 1,
  });
  assert.equal(truthyCurious.ok, false);
  assert.equal(truthyCurious.code, 'NOT_CURIOUS');
  const blankWords = w.write.openQuestion({
    ...base,
    opKey: 'curious-gate-blank-words',
    curious: true,
    herWords: '   ',
  });
  assert.equal(blankWords.ok, false);
  assert.equal(blankWords.code, 'NO_HER_WORDS');

  assert.equal(w.repo.findQuestions({}).length, 0);
  assert.equal(w.repo.getEncounter(a.encounterId).state, 'noticed');

  // Refusals do not consume the one-per-day budget: the first truly curious
  // request still opens the encounter question.
  const ok = w.write.openQuestion({ ...base, opKey: 'curious-gate-ok', curious: true });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(w.repo.getEncounter(a.encounterId).state, 'sparked');
  assert.equal(w.repo.findQuestions({}).length, 1);

  const second = w.write.openQuestion({
    ...base,
    opKey: 'curious-gate-second',
    curious: true,
    originEncounterId: b.encounterId,
  });
  assert.equal(second.ok, false);
  assert.equal(second.code, 'DAILY_LIMIT');
  assert.equal(w.repo.findQuestions({}).length, 1);
});

test('handle.write and handle.internal.open_question require curious===true and herWords for encounter-origin', (t) => {
  const w = makeProviderWorld(t, { indexer: null });
  const { handle, repo } = w;
  bindDesk(handle);
  const a = w.encounter.recordEncounter(recordRequest({ opKey: 'hcurious-record-a' }));

  const base = {
    herWords: 'handle 上的好奇题',
    whyNow: '看见就好奇',
    gap: { missing: '好奇的缺口' },
    origin: 'encounter',
    originEncounterId: a.encounterId,
  };
  const falseViaWrite = handle.write({
    ...SCOPE,
    action: 'open_question',
    request: { ...base, opKey: 'hcurious-write-false', curious: false },
  });
  assert.equal(falseViaWrite.ok, false);
  assert.equal(falseViaWrite.code, 'NOT_CURIOUS');

  const missingViaWrite = handle.write({
    ...SCOPE,
    action: 'open_question',
    request: { ...base, opKey: 'hcurious-write-missing' },
  });
  assert.equal(missingViaWrite.ok, false);
  assert.equal(missingViaWrite.code, 'NOT_CURIOUS');

  const falseViaInternal = handle.internal.open_question({
    ...SCOPE,
    ...base,
    opKey: 'hcurious-internal-false',
    curious: false,
  });
  assert.equal(falseViaInternal.ok, false);
  assert.equal(falseViaInternal.code, 'NOT_CURIOUS');

  const blankWords = handle.write({
    ...SCOPE,
    action: 'open_question',
    request: { ...base, opKey: 'hcurious-write-blank', curious: true, herWords: '   ' },
  });
  assert.equal(blankWords.ok, false);
  assert.equal(blankWords.code, 'NO_HER_WORDS');

  assert.equal(repo.findQuestions({}).length, 0);
  assert.equal(repo.getEncounter(a.encounterId).state, 'noticed');

  // A normal curious===true request passes through the handle entrance.
  const ok = handle.write({
    ...SCOPE,
    action: 'open_question',
    request: { ...base, opKey: 'hcurious-write-ok', curious: true },
  });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(repo.getEncounter(a.encounterId).state, 'sparked');
  assert.equal(repo.findQuestions({}).length, 1);
});
