import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { openDb, closeDb } from '../src/storage/sqlite.mjs';
import { Repository, buildOpKey, newId } from '../src/storage/repository.mjs';
import { MemoryRuleError } from '../src/core/errors.mjs';
import { stableStringify } from '../src/core/idempotency.mjs';

// All timestamps are fixed literals. Every database is a synthetic SQLite file
// below os.tmpdir() that is removed in t.after; no real fish data is read.
const TS = '2026-12-27T00:00:00.000Z';
const LATER = '2026-12-27T01:00:00.000Z';
const TTL = '2026-12-28T00:00:00.000Z';

function tempRepo(t, options) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'associative-memory-m1-02-'));
  const file = path.join(dir, 'memory.sqlite');
  const state = { dir, file, repo: new Repository(file, options) };
  t.after(() => {
    state.repo.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return state;
}

function isInvalid(error) {
  return error instanceof MemoryRuleError && error.code === 'INVALID';
}

function addInterest(repo, id = 'i1', overrides = {}) {
  return repo.insertInterest({
    id,
    herWords: '她原样说出的好奇',
    whyInteresting: '为什么这个值得好奇',
    seenAt: TS,
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  });
}

function addQuestion(repo, id = 'q1', interestId = 'i1', overrides = {}) {
  return repo.insertQuestion({
    id,
    interestId,
    text: '一个待查的问题',
    herWords: '她的原话',
    gap: { known: [], missing: '还缺的那部分', guesses: [] },
    whyNow: '这一轮想问',
    origin: 'conversation',
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  });
}

function addInquiry(repo, id = 'inq1', questionId = 'q1', overrides = {}) {
  return repo.insertInquiry({
    id,
    questionId,
    trigger: 'manual',
    policyVersion: 'v1.1',
    startedAt: TS,
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  });
}

function addEvidence(repo, id = 'ev1', questionId = 'q1', inquiryId = 'inq1', overrides = {}) {
  return repo.insertEvidence({
    id,
    questionId,
    inquiryId,
    kind: 'web',
    url: 'https://example.test/page',
    title: 'Example page',
    quote: '逐字引文',
    accessedAt: TS,
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  });
}

function addRecord(repo, id = 'r1', overrides = {}) {
  return repo.insertRecord({
    id,
    kind: 'episodic',
    entry: 'curiosity',
    domain: 'self',
    gist: '一条候选记录',
    herWords: '这是她的原话',
    confidence: 0.3,
    validFrom: TS,
    lastTouchedAt: TS,
    policyVersion: 'v1.1',
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  });
}

function addAppraisal(repo, id = 'ap1', overrides = {}) {
  return repo.insertAppraisal({
    id,
    questionId: 'q1',
    at: TS,
    curious: false,
    decision: 'skip',
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  });
}

function addTouch(repo, id = 't1', overrides = {}) {
  return repo.insertTouch({
    id,
    recordId: 'r1',
    via: 'explore',
    success: true,
    at: TS,
    opKey: `op-${id}`,
    sourceRef: 'source-ref-1',
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  });
}

function addEncounter(repo, id = 'enc1', overrides = {}) {
  return repo.insertEncounter({
    id,
    sourceKind: 'world_look',
    sourceRef: 'world-look-1',
    occurredAt: TS,
    observedCue: '一个新鲜的 cue',
    ttlAt: TTL,
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  });
}

test('M1-02: repository CRUD keeps camelCase fields, parsed JSON and JS booleans', (t) => {
  const { repo } = tempRepo(t);

  const interest = addInterest(repo, 'i1');
  assert.equal(interest.state, 'spark');
  assert.deepEqual(interest.fromEventIds, []);
  assert.equal(interest.createdAt, TS);

  const question = addQuestion(repo, 'q1', 'i1', {
    gap: { known: [], missing: '缺的那块' },
    cost: { tokens: 2 },
    expectedInfoGain: 0.6,
  });
  assert.deepEqual(question.gap, { known: [], missing: '缺的那块' });
  assert.deepEqual(question.cost, { tokens: 2 });
  assert.equal(question.expectedInfoGain, 0.6);
  assert.equal(question.askCount, 0);
  assert.equal(question.state, 'open');

  const parked = repo.updateQuestion('q1', {
    state: 'parked',
    gap: { missing: '新的缺口' },
    lastShownTurnId: 'turn-1',
    updatedAt: LATER,
  });
  assert.equal(parked.state, 'parked');
  assert.deepEqual(parked.gap, { missing: '新的缺口' });
  assert.equal(parked.lastShownTurnId, 'turn-1');
  assert.equal(parked.updatedAt, LATER);

  // snake_case column aliases are accepted on writes too.
  const renamed = repo.updateInterest('i1', { why_interesting: '更新后的缘由' });
  assert.equal(renamed.whyInteresting, '更新后的缘由');

  const record = addRecord(repo, 'r1');
  assert.equal(record.ownerConfirmed, false);
  assert.equal(record.pinned, false);
  assert.equal(record.paused, false);
  assert.equal(record.learnedAt, TS);
  assert.equal(record.learnedAt, record.createdAt);
  assert.deepEqual(record.touchKinds, []);
  assert.equal(record.evidenceIds, undefined);

  const updated = repo.updateRecord('r1', {
    state: 'active',
    pinned: true,
    paused: true,
    ownerConfirmed: true,
    touchKinds: ['explore', 'self_recall'],
    touchCount: 2,
    updatedAt: LATER,
  });
  assert.equal(updated.state, 'active');
  assert.equal(updated.pinned, true);
  assert.equal(updated.paused, true);
  assert.equal(updated.ownerConfirmed, true);
  assert.deepEqual(updated.touchKinds, ['explore', 'self_recall']);
  assert.equal(updated.touchCount, 2);

  assert.throws(() => repo.updateRecord('r1', { learnedAt: TS }), isInvalid);
  assert.throws(() => repo.updateRecord('r1', { notAColumn: 1 }), isInvalid);
  assert.throws(() => repo.updateRecord('r1', { id: 'other' }), isInvalid);
  repo.updateRecord('r1', { id: 'r1' });

  assert.deepEqual(repo.findRecords({ state: 'active' }).map((entry) => entry.id), ['r1']);
  assert.deepEqual(repo.findRecords({ state: ['active', 'provisional'] }).map((entry) => entry.id), ['r1']);
  assert.deepEqual(repo.findRecords({ paused: true }).map((entry) => entry.id), ['r1']);
  assert.deepEqual(repo.findRecords({ state: 'active', entry: 'anchor' }), []);
  assert.deepEqual(repo.findRecords({ state: 'active', limit: 1, orderBy: 'createdAt', direction: 'desc' }).map((entry) => entry.id), ['r1']);
  assert.deepEqual(repo.findRecords({ entry: 'curiosity' }).map((entry) => entry.id), ['r1']);
  assert.throws(() => repo.findRecords({ nope: 1 }), isInvalid);
  assert.equal(repo.getRecord('missing'), null);
});

test('M1-02: inquiry, evidence, appraisal and record_evidence primitives round-trip', (t) => {
  const { repo } = tempRepo(t);
  addInterest(repo, 'i1');
  addQuestion(repo, 'q1', 'i1');
  addInquiry(repo, 'inq1', 'q1', {
    budget: { search: 2, fetch: 3 },
    used: { search: 1, fetch: 0 },
    steps: [{ kind: 'search', query: '公共主题词' }],
  });

  const inquiry = repo.getInquiry('inq1');
  assert.deepEqual(inquiry.budget, { search: 2, fetch: 3 });
  assert.deepEqual(inquiry.used, { search: 1, fetch: 0 });
  assert.deepEqual(inquiry.steps, [{ kind: 'search', query: '公共主题词' }]);
  assert.equal(inquiry.trigger, 'manual');
  assert.equal(inquiry.state, 'created');
  const advanced = repo.updateInquiry('inq1', { state: 'looking', endedAt: LATER, updatedAt: LATER });
  assert.equal(advanced.state, 'looking');
  assert.equal(advanced.endedAt, LATER);

  const ev1 = addEvidence(repo, 'ev1');
  assert.equal(ev1.state, 'active');
  assert.equal(ev1.verification, 'attested_by_her');
  assert.equal(ev1.credibility, 0.5);
  const ev2 = addEvidence(repo, 'ev2', 'q1', 'inq1', {
    verification: 'snapshot_verified',
    snapshotHash: 'abc123',
    snapshotRef: 'snapshot://one',
    supersedes: 'ev1',
  });
  assert.equal(ev2.verification, 'snapshot_verified');
  assert.equal(ev2.supersedes, 'ev1');
  assert.deepEqual(repo.listEvidenceForQuestion('q1').map((entry) => entry.id), ['ev1', 'ev2']);
  assert.deepEqual(repo.listEvidenceForInquiry('inq1').map((entry) => entry.id), ['ev1', 'ev2']);
  assert.equal(repo.getEvidence('missing'), null);

  const appraisal = addAppraisal(repo, 'ap1', {
    curious: true,
    resolved: false,
    scores: { curiosity: 0.8 },
    candidate: { gist: 'candidate', kind: 'episodic' },
    decision: 'commit',
    herWords: '她的原话',
  });
  assert.equal(appraisal.curious, true);
  assert.equal(appraisal.resolved, false);
  assert.deepEqual(appraisal.scores, { curiosity: 0.8 });
  assert.deepEqual(appraisal.candidate, { gist: 'candidate', kind: 'episodic' });
  assert.equal(appraisal.recordId, null);
  assert.equal(appraisal.confidenceAfter, null);

  addRecord(repo, 'r1');
  const committed = repo.updateAppraisal('ap1', { recordId: 'r1', confidenceAfter: 0.5 });
  assert.equal(committed.recordId, 'r1');
  assert.equal(committed.confidenceAfter, 0.5);

  assert.deepEqual(repo.linkRecordEvidence('r1', ['ev1', 'ev2']), ['ev1', 'ev2']);
  assert.deepEqual(repo.linkRecordEvidence('r1', ['ev1', 'ev1']), ['ev1', 'ev2']);
  assert.deepEqual(repo.linkEvidence('r1', 'ev2'), ['ev1', 'ev2']);
  assert.deepEqual(repo.listRecordEvidence('r1'), ['ev1', 'ev2']);
  assert.deepEqual(repo.listEvidenceForRecord('r1').map((entry) => entry.id), ['ev1', 'ev2']);
  assert.deepEqual(repo.getRecordWithEvidence('r1').evidenceIds, ['ev1', 'ev2']);
  assert.equal(repo.getRecordWithEvidence('missing'), null);
  assert.equal(repo.getRecord('r1').evidenceIds, undefined);
  assert.equal(repo.unlinkEvidence('r1', 'ev1'), true);
  assert.equal(repo.unlinkEvidence('r1', 'ev1'), false);
  assert.deepEqual(repo.listRecordEvidence('r1'), ['ev2']);
});

test('M1-02: touch op_key is unique; encounter, contradiction, edge, audit, meta and tombstone persist', (t) => {
  const { repo } = tempRepo(t);
  addInterest(repo, 'i1');
  addQuestion(repo, 'q1', 'i1');
  addRecord(repo, 'r1');
  addRecord(repo, 'r2');

  const touch = addTouch(repo, 't1', { opKey: 'op-shared' });
  assert.equal(touch.success, true);
  assert.equal(touch.attestation, 'self_report');
  assert.equal(touch.recordId, 'r1');
  assert.throws(
    () => addTouch(repo, 't2', { opKey: 'op-shared' }),
    /UNIQUE constraint failed: am_touch\.op_key/,
  );
  assert.equal(repo.getTouch('t2'), null);
  assert.equal(repo.getTouchByOpKey('op-shared').id, 't1');
  const failed = addTouch(repo, 't3', { opKey: 'op-failed', success: false, sourceRef: null, via: 'self_recall' });
  assert.equal(failed.success, false);
  assert.equal(failed.sourceRef, null);
  assert.equal(failed.via, 'self_recall');
  assert.deepEqual(repo.findTouches({ recordId: 'r1' }).map((entry) => entry.id), ['t1', 't3']);

  const encounter = addEncounter(repo, 'enc1', {
    entityKeys: ['灯塔', '潮汐'],
    noveltySignal: { unfamiliarity: 0.4, surprise: 0.2 },
    contextSnippet: '一个不可信的 cue 片段',
  });
  assert.deepEqual(encounter.entityKeys, ['灯塔', '潮汐']);
  assert.deepEqual(encounter.noveltySignal, { unfamiliarity: 0.4, surprise: 0.2 });
  assert.equal(encounter.state, 'noticed');
  assert.equal(encounter.contextSnippet, '一个不可信的 cue 片段');
  const sparked = repo.updateEncounter('enc1', { state: 'sparked', updatedAt: LATER });
  assert.equal(sparked.state, 'sparked');
  assert.equal(sparked.updatedAt, LATER);
  assert.deepEqual(repo.findEncounters({ state: 'sparked' }).map((entry) => entry.id), ['enc1']);

  const contradiction = repo.insertContradiction({
    id: 'c1',
    questionId: 'q1',
    detectedAt: TS,
    recordIds: ['r1', 'r2'],
    evidenceIds: [],
    createdAt: TS,
    updatedAt: TS,
  });
  assert.deepEqual(contradiction.recordIds, ['r1', 'r2']);
  assert.equal(contradiction.state, 'open');
  const resolved = repo.updateContradiction('c1', { state: 'resolved', resolution: 'superseded', updatedAt: LATER });
  assert.equal(resolved.resolution, 'superseded');

  const edge = repo.insertAssociationEdge({
    id: 'edge1',
    fromRecordId: 'r1',
    toRecordId: 'r2',
    relation: 'thematic',
    why: '她说的联系理由',
    createdAt: TS,
    updatedAt: TS,
  });
  assert.equal(edge.coActivationCount, 0);
  assert.equal(edge.strength, 0.5);
  assert.deepEqual(repo.findAssociationEdges({ fromRecordId: 'r1' }).map((entry) => entry.id), ['edge1']);

  const audit = repo.insertAudit({
    id: 'au1',
    at: TS,
    actor: 'provider',
    action: 'test-transition',
    objectType: 'record',
    objectId: 'r1',
    beforeHash: 'hash-before',
    afterHash: 'hash-after',
    policyVersion: 'v1.1',
    note: 'id/hash only',
  });
  assert.equal(audit.objectId, 'r1');
  assert.equal(audit.note, 'id/hash only');
  assert.equal(repo.getAudit('au1').afterHash, 'hash-after');

  const dnm = repo.insertDoNotMention({
    id: 'dnm1',
    scope: 'owner:desk',
    target: { kind: 'term', ref: '不要提的词' },
    source: 'owner',
    createdAt: TS,
    updatedAt: TS,
  });
  assert.deepEqual(dnm.target, { kind: 'term', ref: '不要提的词' });
  assert.equal(dnm.state, 'active');
  const revoked = repo.updateDoNotMention('dnm1', { state: 'revoked', revokedAt: LATER, updatedAt: LATER });
  assert.equal(revoked.state, 'revoked');
  assert.equal(revoked.revokedAt, LATER);

  const tombstone = repo.insertTombstone({ recordId: 'r2', action: 'forget', at: LATER, reasonHash: 'reason-hash' });
  assert.equal(tombstone.recordId, 'r2');
  assert.equal(repo.getTombstone('r2').action, 'forget');

  assert.equal(repo.getMeta('schema_version'), '1');
  assert.equal(repo.getMeta('policy_version'), 'v1.1');
  repo.setMeta('index_watermark', '0');
  assert.equal(repo.getMeta('index_watermark'), '0');
  repo.setMeta('index_watermark', '5');
  assert.equal(repo.getMeta('index_watermark'), '5');
  assert.equal(repo.listMeta().index_watermark, '5');
});

test('M1-02: findLiveQuestionByInterest matches one live question and accepts park/state widening', (t) => {
  const { repo } = tempRepo(t);
  addInterest(repo, 'i1', { herWords: '同一个兴趣', whyInteresting: '同一个缘由' });
  addInterest(repo, 'i2', { herWords: '别的兴趣', whyInteresting: '别的缘由' });
  addQuestion(repo, 'q1', 'i1');

  const byWords = repo.findLiveQuestionByInterest({ herWords: '同一个兴趣', whyInteresting: '同一个缘由' });
  assert.equal(byWords.id, 'q1');
  assert.equal(byWords.interestId, 'i1');
  assert.equal(repo.findLiveQuestionByInterest({ interestId: 'i1' }).id, 'q1');
  assert.equal(repo.findLiveQuestionByInterest({ herWords: '不存在', whyInteresting: '同一个缘由' }), null);
  assert.equal(repo.findLiveQuestionByInterest({ interestId: 'i2' }), null);

  repo.updateQuestion('q1', { state: 'parked', updatedAt: LATER });
  assert.equal(repo.findLiveQuestionByInterest({ interestId: 'i1' }), null);
  assert.equal(
    repo.findLiveQuestionByInterest({ interestId: 'i1', states: ['open', 'in_check', 'parked'] }).id,
    'q1',
  );
  assert.throws(() => repo.findLiveQuestionByInterest({ interestKey: 'legacy-key' }), isInvalid);
  assert.throws(() => repo.findLiveQuestionByInterest({ herWords: '同一个兴趣' }), isInvalid);
});

test('M1-02: executeOperation replays the same key without rerunning; a new attempt key runs again', (t) => {
  const { repo } = tempRepo(t);
  let runs = 0;
  const key = buildOpKey({
    ownerId: 'owner:desk',
    sessionId: 'session-1',
    method: 'record.create',
    operationId: 'attempt-1',
  });
  assert.equal(key, buildOpKey({ ownerId: 'owner:desk', sessionId: 'session-1', method: 'record.create', operationId: 'attempt-1' }));
  assert.notEqual(key, buildOpKey({ ownerId: 'owner:desk', sessionId: 'session-1', method: 'record.create', operationId: 'attempt-2' }));
  assert.notEqual(key, buildOpKey({ ownerId: 'owner:desk', sessionId: 'session-2', method: 'record.create', operationId: 'attempt-1' }));
  assert.notEqual(key, buildOpKey({ ownerId: 'owner:desk', sessionId: 'session-1', method: 'record.update', operationId: 'attempt-1' }));
  assert.throws(() => buildOpKey({ ownerId: 'owner:desk', sessionId: 'session-1', method: 'm', operationId: '' }), isInvalid);

  const payload = { a: 1, nested: { c: 2, d: [3, 4] } };
  const run = (tx) => {
    runs += 1;
    addRecord(tx, `r-${runs}`);
    return { recordId: `r-${runs}`, ids: ['r-%d'], digest: 'sha256:abc' };
  };

  const first = repo.executeOperation({ opKey: key, method: 'record.create', payload, at: TS }, run);
  assert.deepEqual(first, { replayed: false, result: { recordId: 'r-1', ids: ['r-%d'], digest: 'sha256:abc' } });
  assert.equal(runs, 1);

  // Different key order => same canonical payload => replay, not a rerun.
  const second = repo.executeOperation({
    opKey: key,
    method: 'record.create',
    payload: { nested: { d: [3, 4], c: 2 }, a: 1 },
    at: LATER,
  }, run);
  assert.equal(second.replayed, true);
  assert.deepEqual(second.result, first.result);
  assert.equal(runs, 1);
  assert.equal(repo.findRecords({}).length, 1);

  const receipt = repo.getIdempotency(key);
  assert.equal(receipt.pending, false);
  assert.equal(receipt.method, 'record.create');
  assert.match(receipt.payloadHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(receipt.result, first.result);
  assert.equal(receipt.createdAt, TS);

  const otherKey = buildOpKey({
    ownerId: 'owner:desk',
    sessionId: 'session-1',
    method: 'record.create',
    operationId: 'attempt-2',
  });
  const third = repo.executeOperation({ opKey: otherKey, method: 'record.create', payload, at: LATER }, run);
  assert.equal(third.replayed, false);
  assert.equal(runs, 2);
  assert.equal(repo.findRecords({}).length, 2);

  // A non-serialisable result fails and rolls back the placeholder and writes.
  assert.throws(
    () => repo.executeOperation({ opKey: 'op-bad-result', method: 'record.create', payload: {}, at: TS }, (tx) => {
      addRecord(tx, 'r-bad-result');
      return { nope: 1n };
    }),
    isInvalid,
  );
  assert.equal(repo.getRecord('r-bad-result'), null);
  assert.equal(repo.getIdempotency('op-bad-result'), null);
});

test('M1-02: same opKey with a different payload or method throws STALE (cause OPKEY_CONFLICT) and leaves no side effect', (t) => {
  const { repo } = tempRepo(t);
  let runs = 0;
  const key = 'op-conflict';
  const first = repo.executeOperation({ opKey: key, method: 'method.one', payload: { v: 1 }, at: TS }, () => {
    runs += 1;
    addEncounter(repo, 'enc-a');
    return { encounterId: 'enc-a' };
  });
  assert.equal(first.replayed, false);

  const expectConflict = (request) => {
    let thrown;
    try {
      repo.executeOperation(request, () => {
        runs += 1;
        addEncounter(repo, 'enc-b');
        return { encounterId: 'enc-b' };
      });
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown instanceof MemoryRuleError, 'expected a MemoryRuleError');
    assert.equal(thrown.code, 'STALE');
    assert.equal(thrown.cause?.code, 'OPKEY_CONFLICT');
    assert.match(thrown.message, /OPKEY_CONFLICT/);
  };

  expectConflict({ opKey: key, method: 'method.one', payload: { v: 2 }, at: TS });
  expectConflict({ opKey: key, method: 'method.two', payload: { v: 1 }, at: TS });

  assert.equal(runs, 1);
  assert.equal(repo.findEncounters({}).length, 1);
  assert.equal(repo.getEncounter('enc-b'), null);
  assert.equal(repo.getIdempotency(key).method, 'method.one');

  // The conflict did not poison the original receipt.
  const replay = repo.executeOperation({ opKey: key, method: 'method.one', payload: { v: 1 }, at: TS }, () => {
    throw new Error('must not run on replay');
  });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, first.result);
});

test('M1-02: am_idempotency.result_json stores only safe receipts, never herWords/gist/quote body text', (t) => {
  const state = tempRepo(t);
  const { repo, file } = state;
  const secret = '只该留在 canonical 的私密原话-secret';
  const gist = '只该留在 canonical 的候选 gist-secret';
  const quote = '只该留在 canonical 的直接引文-secret';
  let runs = 0;

  const first = repo.executeOperation({
    opKey: 'op-safe-receipt',
    method: 'appraise_and_commit',
    payload: { questionId: 'q1', curious: true },
    at: TS,
  }, (tx) => {
    runs += 1;
    addInterest(tx, 'i1');
    addQuestion(tx, 'q1', 'i1');
    addRecord(tx, 'r1', { gist, herWords: secret });
    return {
      ok: true,
      entry: 'curiosity',
      recordId: 'r1',
      appraisalId: 'ap1',
      evidenceIds: ['ev1', 'ev2'],
      confidence: 0.3,
      record: { id: 'r1', gist, herWords: secret, confidence: 0.3, touchKinds: ['explore'] },
      appraisal: {
        id: 'ap1',
        herWords: secret,
        candidate: { kind: 'semantic', gist },
        scores: { surprise: 0.5 },
      },
      question: { id: 'q1', herWords: secret, gap: { missing: 'secret gap' } },
      herWords: secret,
      gist,
      quote,
      detail: `detail ${secret}`,
    };
  });

  assert.equal(first.replayed, false);
  assert.equal(runs, 1);
  assert.equal(first.result.ok, true);
  assert.equal(first.result.entry, 'curiosity');
  assert.equal(first.result.recordId, 'r1');
  assert.equal(first.result.appraisalId, 'ap1');
  assert.deepEqual(first.result.evidenceIds, ['ev1', 'ev2']);
  assert.equal(first.result.confidence, 0.3);

  const raw = openDb(file);
  let rawText;
  try {
    const row = raw.prepare('SELECT result_json AS resultJson FROM am_idempotency WHERE op_key = ?')
      .get('op-safe-receipt');
    assert.ok(row && typeof row.resultJson === 'string');
    rawText = row.resultJson;
    assert.deepEqual(JSON.parse(rawText), first.result);
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM am_idempotency WHERE result_json IS NULL').get().n, 0);
  } finally {
    closeDb(raw);
  }
  for (const forbidden of [secret, gist, quote, 'herWords', 'gist', 'quote', 'detail', 'candidate', 'missing']) {
    assert.equal(rawText.includes(forbidden), false, `result_json leaked ${forbidden}: ${rawText}`);
  }
  assert.match(rawText, /"recordId":"r1"/);
  assert.match(rawText, /"entry":"curiosity"/);

  // Canonical still has the full text; only the receipt is slim.
  assert.equal(repo.getRecord('r1').gist, gist);
  assert.equal(repo.getRecord('r1').herWords, secret);

  const replay = repo.executeOperation({
    opKey: 'op-safe-receipt',
    method: 'appraise_and_commit',
    payload: { questionId: 'q1', curious: true },
    at: LATER,
  }, () => {
    runs += 1;
    return { ok: false };
  });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, first.result);
  assert.equal(runs, 1);
  assert.deepEqual(repo.getIdempotency('op-safe-receipt').result, first.result);

  // An explicit summarizeResult replaces the default projection.
  const custom = repo.executeOperation({
    opKey: 'op-custom-receipt',
    method: 'record.create',
    payload: { n: 2 },
    at: TS,
    summarizeResult: (result, context) => ({
      ok: result.ok,
      recordId: result.recordId,
      method: context.method,
    }),
  }, (tx) => {
    addRecord(tx, 'r2', { gist: 'custom gist-secret', herWords: 'custom herWords-secret' });
    return { ok: true, recordId: 'r2', gist: 'custom gist-secret' };
  });
  assert.deepEqual(custom.result, { ok: true, recordId: 'r2', method: 'record.create' });
  const customRaw = openDb(file);
  try {
    const text = customRaw.prepare('SELECT result_json AS resultJson FROM am_idempotency WHERE op_key = ?')
      .get('op-custom-receipt').resultJson;
    assert.equal(text.includes('custom gist-secret'), false);
    assert.equal(text.includes('custom herWords-secret'), false);
  } finally {
    closeDb(customRaw);
  }
  const customReplay = repo.executeOperation({
    opKey: 'op-custom-receipt',
    method: 'record.create',
    payload: { n: 2 },
    at: TS,
  }, () => ({ ok: false }));
  assert.deepEqual(customReplay, {
    replayed: true,
    result: { ok: true, recordId: 'r2', method: 'record.create' },
  });

  // A custom projection that tries to persist a body field is rejected.
  assert.throws(() => repo.executeOperation({
    opKey: 'op-body-receipt',
    method: 'record.create',
    payload: { n: 3 },
    at: TS,
    summarizeResult: () => ({ ok: true, gist: 'must-not-persist' }),
  }, (tx) => {
    addRecord(tx, 'r3');
    return { ok: true };
  }), isInvalid);
  assert.equal(repo.getRecord('r3'), null);
  assert.equal(repo.getIdempotency('op-body-receipt'), null);
});

test('M1-02: a committed NULL placeholder is retried and filled, never a permanent UNAVAILABLE', (t) => {
  const state = tempRepo(t);
  const { repo, file } = state;
  const opKey = 'op-pending-placeholder';
  const method = 'record.create';
  const payload = { x: 1 };
  const payloadHash = createHash('sha256').update(stableStringify(payload)).digest('hex');

  const seed = openDb(file);
  try {
    seed.prepare(
      `INSERT INTO am_idempotency (op_key, method, payload_hash, result_json, created_at)
       VALUES (?, ?, ?, NULL, ?)`,
    ).run(opKey, method, payloadHash, TS);
  } finally {
    closeDb(seed);
  }
  assert.equal(repo.getIdempotency(opKey).pending, true);
  assert.equal(repo.getIdempotency(opKey).result, null);

  let runs = 0;
  const first = repo.executeOperation({ opKey, method, payload, at: LATER }, (tx) => {
    runs += 1;
    addRecord(tx, 'r-rescued');
    return { ok: true, recordId: 'r-rescued' };
  });
  assert.deepEqual(first, { replayed: false, result: { ok: true, recordId: 'r-rescued' } });
  assert.equal(runs, 1);
  const receipt = repo.getIdempotency(opKey);
  assert.equal(receipt.pending, false);
  assert.equal(receipt.createdAt, TS); // the original placeholder timestamp is kept
  assert.equal(receipt.method, method);

  const replay = repo.executeOperation({ opKey, method, payload, at: LATER }, () => {
    runs += 1;
    return null;
  });
  assert.deepEqual(replay, { replayed: true, result: { ok: true, recordId: 'r-rescued' } });
  assert.equal(runs, 1);

  // A pending row with a different payload must still conflict, not be overwritten.
  const conflictKey = 'op-pending-conflict';
  const seed2 = openDb(file);
  try {
    seed2.prepare(
      `INSERT INTO am_idempotency (op_key, method, payload_hash, result_json, created_at)
       VALUES (?, ?, ?, NULL, ?)`,
    ).run(conflictKey, method, payloadHash, TS);
  } finally {
    closeDb(seed2);
  }
  let thrown;
  try {
    repo.executeOperation({ opKey: conflictKey, method, payload: { x: 2 } }, () => {
      runs += 1;
      return null;
    });
  } catch (error) {
    thrown = error;
  }
  assert.equal(thrown?.code, 'STALE');
  assert.equal(thrown?.cause?.code, 'OPKEY_CONFLICT');
  assert.equal(repo.getIdempotency(conflictKey).pending, true);
  assert.equal(runs, 1);
});

test('M1-02: a failing callback rolls back writes and the placeholder; the same key is retryable', (t) => {
  const state = tempRepo(t);
  const { repo } = state;
  addInterest(repo, 'i1');
  let attempts = 0;

  assert.throws(
    () => repo.executeOperation({ opKey: 'op-retry', method: 'record.create', payload: { x: 1 }, at: TS }, (tx) => {
      attempts += 1;
      addRecord(tx, 'r-bad');
      tx.insertAudit({
        id: 'au-bad',
        at: TS,
        actor: 'provider',
        action: 'candidate',
        objectType: 'record',
        objectId: 'r-bad',
        policyVersion: 'v1.1',
      });
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(attempts, 1);
  assert.equal(repo.getRecord('r-bad'), null);
  assert.equal(repo.getAudit('au-bad'), null);
  assert.equal(repo.getIdempotency('op-retry'), null);
  const raw = openDb(state.file);
  try {
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM am_idempotency WHERE op_key = ?').get('op-retry').n, 0);
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM am_idempotency WHERE result_json IS NULL').get().n, 0);
  } finally {
    closeDb(raw);
  }

  const retried = repo.executeOperation({ opKey: 'op-retry', method: 'record.create', payload: { x: 1 }, at: TS }, (tx) => {
    attempts += 1;
    addRecord(tx, 'r-good');
    return { recordId: 'r-good' };
  });
  assert.deepEqual(retried, { replayed: false, result: { recordId: 'r-good' } });
  assert.equal(attempts, 2);
  assert.equal(repo.getRecord('r-good').id, 'r-good');
  assert.equal(repo.getIdempotency('op-retry').pending, false);
  assert.equal(repo.getIdempotency('op-retry').result.recordId, 'r-good');

  // A nested savepoint can roll back only the inner work.
  repo.transaction(() => {
    addRecord(repo, 'r-outer');
    assert.throws(
      () => repo.transaction(() => {
        addRecord(repo, 'r-inner');
        throw new Error('inner');
      }),
      /inner/,
    );
    assert.equal(repo.getRecord('r-inner'), null);
    assert.equal(repo.getRecord('r-outer').id, 'r-outer');
  });
  assert.equal(repo.getRecord('r-outer').id, 'r-outer');
  assert.equal(repo.getRecord('r-inner'), null);

  // An uncaught error in an outer transaction rolls back everything.
  assert.throws(
    () => repo.transaction(() => {
      addRecord(repo, 'r-outer-bad');
      throw new Error('outer');
    }),
    /outer/,
  );
  assert.equal(repo.getRecord('r-outer-bad'), null);

  // Async callbacks are rejected: a sync SQLite transaction cannot span awaits.
  assert.throws(() => repo.transaction(async () => {}), isInvalid);
  assert.equal(repo.getRecord('r-good').id, 'r-good');
});

test('M1-02: write primitives use BEGIN IMMEDIATE when called on an existing DatabaseSync', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'associative-memory-m1-02-'));
  const file = path.join(dir, 'memory.sqlite');
  const db = openDb(file);
  const repo = new Repository(db);
  t.after(() => {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(db.isTransaction, false);
  let wasInTransaction = false;
  repo.transaction(() => {
    wasInTransaction = db.isTransaction;
    addInterest(repo, 'i1');
    addRecord(repo, 'r1');
    assert.equal(db.isTransaction, true);
  });
  assert.equal(wasInTransaction, true);
  assert.equal(db.isTransaction, false);
  assert.equal(repo.getRecord('r1').id, 'r1');
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);

  repo.close();
  assert.equal(db.isOpen, false);
  repo.close(); // idempotent
});

test('M1-02: committed canonical rows survive close/reopen and replay before any index work', (t) => {
  const state = tempRepo(t);
  let runs = 0;
  const key = 'op-reopen';
  const payload = { v: 1 };
  const run = (tx) => {
    runs += 1;
    addRecord(tx, 'r-keep');
    return { recordId: 'r-keep' };
  };

  const first = state.repo.executeOperation({ opKey: key, method: 'record.create', payload, at: TS }, run);
  assert.equal(first.replayed, false);

  // No index has been written (M1-02 has no indexer). A second connection
  // opened before the first is closed already sees the committed canonical row.
  const other = new Repository(state.file);
  try {
    assert.equal(other.getRecord('r-keep').id, 'r-keep');
    assert.deepEqual(other.findRecords({ state: 'provisional' }).map((entry) => entry.id), ['r-keep']);
    const replayed = other.executeOperation({ opKey: key, method: 'record.create', payload, at: TS }, () => {
      throw new Error('must not run on replay');
    });
    assert.equal(replayed.replayed, true);
    assert.deepEqual(replayed.result, first.result);
    assert.equal(runs, 1);
  } finally {
    other.close();
  }

  state.repo.close(); // simulate shutdown after commit, before any index step
  const reopened = new Repository(state.file);
  try {
    const record = reopened.getRecord('r-keep');
    assert.equal(record.id, 'r-keep');
    assert.equal(record.state, 'provisional');
    assert.equal(record.createdAt, TS);
    assert.equal(reopened.findRecords({}).length, 1);
    const replayed = reopened.executeOperation({ opKey: key, method: 'record.create', payload, at: TS }, () => {
      throw new Error('must not run on replay');
    });
    assert.equal(replayed.replayed, true);
    assert.deepEqual(replayed.result, first.result);
    assert.equal(runs, 1);
    assert.equal(reopened.getIdempotency(key).pending, false);
  } finally {
    reopened.close();
  }
});

const CRASH_WORKER_SOURCE = `
const { workerData } = require('node:worker_threads');
(async () => {
  const { Repository } = await import(workerData.repoUrl);
  const repo = new Repository(workerData.file, { migrate: false });
  repo.executeOperation(
    { opKey: workerData.opKey, method: 'record.create', payload: { attempt: 'crash' }, at: workerData.at },
    (tx) => {
      tx.insertRecord({
        id: 'r-crash',
        kind: 'episodic',
        entry: 'curiosity',
        domain: 'self',
        gist: 'committed before abrupt exit',
        herWords: '她的原话',
        confidence: 0.3,
        validFrom: workerData.at,
        lastTouchedAt: workerData.at,
        policyVersion: 'v1.1',
        createdAt: workerData.at,
        updatedAt: workerData.at,
      });
      return { recordId: 'r-crash' };
    },
  );
  process.exit(0);
})();
`;

test('M1-02: a committed operation survives an abrupt worker exit before any index step', { timeout: 15000 }, async (t) => {
  const state = tempRepo(t);
  const opKey = 'op-crash';
  const repoUrl = new URL('../src/storage/repository.mjs', import.meta.url).href;
  const worker = new Worker(CRASH_WORKER_SOURCE, {
    eval: true,
    workerData: { repoUrl, file: state.file, opKey, at: TS },
  });
  const exitCode = await new Promise((resolve, reject) => {
    worker.once('error', reject);
    worker.once('exit', resolve);
  });
  assert.equal(exitCode, 0);

  const reopened = new Repository(state.file);
  try {
    assert.equal(reopened.getRecord('r-crash').gist, 'committed before abrupt exit');
    assert.equal(reopened.findRecords({}).length, 1);
    const replay = reopened.executeOperation({
      opKey,
      method: 'record.create',
      payload: { attempt: 'crash' },
      at: TS,
    }, () => {
      throw new Error('must not run on replay');
    });
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, { recordId: 'r-crash' });
    assert.equal(reopened.getIdempotency(opKey).pending, false);
  } finally {
    reopened.close();
  }
});

const CRASH_MID_WORKER_SOURCE = `
const { workerData } = require('node:worker_threads');
(async () => {
  const { Repository } = await import(workerData.repoUrl);
  const repo = new Repository(workerData.file, { migrate: false });
  repo.executeOperation(
    { opKey: workerData.opKey, method: 'record.create', payload: { attempt: 'crash-mid' }, at: workerData.at },
    (tx) => {
      tx.insertRecord({
        id: 'r-crash-mid',
        kind: 'episodic',
        entry: 'curiosity',
        domain: 'self',
        gist: 'never committed',
        herWords: '她的原话',
        confidence: 0.3,
        validFrom: workerData.at,
        lastTouchedAt: workerData.at,
        policyVersion: 'v1.1',
        createdAt: workerData.at,
        updatedAt: workerData.at,
      });
      process.exit(1); // die inside the transaction: placeholder + record never commit
    },
  );
})();
`;

test('M1-02: an abrupt exit inside an operation rolls back placeholder and writes; same key retries', { timeout: 15000 }, async (t) => {
  const state = tempRepo(t);
  const opKey = 'op-crash-mid';
  const repoUrl = new URL('../src/storage/repository.mjs', import.meta.url).href;
  const worker = new Worker(CRASH_MID_WORKER_SOURCE, {
    eval: true,
    workerData: { repoUrl, file: state.file, opKey, at: TS },
  });
  const exitCode = await new Promise((resolve, reject) => {
    worker.once('error', reject);
    worker.once('exit', resolve);
  });
  assert.equal(exitCode, 1);

  const reopened = new Repository(state.file);
  try {
    assert.equal(reopened.getRecord('r-crash-mid'), null);
    assert.equal(reopened.getIdempotency(opKey), null);
    const raw = openDb(state.file);
    try {
      assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM am_idempotency WHERE op_key = ?').get(opKey).n, 0);
      assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM am_idempotency WHERE result_json IS NULL').get().n, 0);
    } finally {
      closeDb(raw);
    }
  } finally {
    reopened.close();
  }

  let runs = 0;
  const retried = state.repo.executeOperation({
    opKey,
    method: 'record.create',
    payload: { attempt: 'crash-mid' },
    at: TS,
  }, (tx) => {
    runs += 1;
    addRecord(tx, 'r-crash-mid');
    return { recordId: 'r-crash-mid' };
  });
  assert.deepEqual(retried, { replayed: false, result: { recordId: 'r-crash-mid' } });
  assert.equal(runs, 1);
  assert.equal(state.repo.getRecord('r-crash-mid').id, 'r-crash-mid');
});

const RACE_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  let repo = null;
  try {
    const { Repository } = await import(workerData.repoUrl);
    repo = new Repository(workerData.file, { migrate: false });
    parentPort.postMessage({ type: 'ready' });
    Atomics.wait(new Int32Array(workerData.gate), 0, 0, 15000);
    const out = repo.executeOperation(
      { opKey: workerData.opKey, method: 'test.race', payload: { attempt: 'same' }, at: workerData.at },
      (tx) => {
        const encounterId = tx.getId('enc');
        tx.insertEncounter({
          id: encounterId,
          sourceKind: 'ambient_event',
          sourceRef: 'race-ref',
          occurredAt: workerData.at,
          observedCue: 'racing cue',
          ttlAt: workerData.ttl,
          createdAt: workerData.at,
          updatedAt: workerData.at,
        });
        return { encounterId };
      },
    );
    repo.close();
    repo = null;
    parentPort.postMessage({ type: 'done', out });
  } catch (error) {
    parentPort.postMessage({ type: 'error', code: error && error.code, message: String(error && error.message) });
  } finally {
    if (repo) repo.close();
  }
})();
`;

test('M1-02: two independent connections racing the same opKey commit exactly one business effect', { timeout: 30000 }, async (t) => {
  const state = tempRepo(t);
  const opKey = 'op-race';
  const gate = new SharedArrayBuffer(4);
  const gateView = new Int32Array(gate);
  const repoUrl = new URL('../src/storage/repository.mjs', import.meta.url).href;
  const workers = [0, 1].map(() => new Worker(RACE_WORKER_SOURCE, {
    eval: true,
    workerData: { repoUrl, file: state.file, opKey, at: TS, ttl: TTL, gate },
  }));

  let messages;
  try {
    messages = await new Promise((resolve, reject) => {
      let ready = 0;
      let finished = 0;
      const collected = [];
      for (const worker of workers) {
        worker.on('message', (message) => {
          if (message.type === 'ready') {
            ready += 1;
            if (ready === 2) {
              Atomics.store(gateView, 0, 1);
              Atomics.notify(gateView, 0);
            }
            return;
          }
          collected.push(message);
          finished += 1;
          if (finished === 2) resolve(collected);
        });
        worker.on('error', reject);
        worker.on('exit', (code) => {
          if (code !== 0 && finished < 2) reject(new Error(`race worker exited with ${code}`));
        });
      }
    });
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }

  assert.deepEqual(messages.filter((message) => message.type === 'error'), []);
  const outcomes = messages.filter((message) => message.type === 'done').map((message) => message.out);
  assert.equal(outcomes.length, 2);
  assert.equal(outcomes.filter((outcome) => outcome.replayed === false).length, 1);
  assert.equal(outcomes.filter((outcome) => outcome.replayed === true).length, 1);
  assert.deepEqual(outcomes[0].result, outcomes[1].result);
  assert.match(outcomes[0].result.encounterId, /^enc_/);

  const raw = openDb(state.file);
  try {
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM am_encounter').get().n, 1);
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM am_idempotency WHERE op_key = ?').get(opKey).n, 1);
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM am_encounter WHERE id = ?').get(outcomes[0].result.encounterId).n, 1);
  } finally {
    closeDb(raw);
  }

  const replay = state.repo.executeOperation({ opKey, method: 'test.race', payload: { attempt: 'same' }, at: TS }, () => {
    throw new Error('must not run on replay');
  });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, outcomes[0].result);
});

test('M1-02: newId produces opaque prefixed ids and unknown helpers reject bad input', () => {
  const first = newId('rec');
  const second = newId('rec');
  assert.match(first, /^rec_[0-9a-f-]{36}$/);
  assert.notEqual(first, second);
  assert.match(newId(), /^id_/);
  assert.throws(() => newId(''), isInvalid);
  assert.throws(() => buildOpKey(null), isInvalid);
});
