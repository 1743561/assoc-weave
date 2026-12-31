import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createWriteService,
  WRITE_SERVICE_AUDIT,
  WRITE_SERVICE_CODES,
} from '../src/services/write-service.mjs';
import { ANCHOR_GATE_CODES } from '../src/core/write-gates.mjs';
import { applyDecay } from '../src/core/lifecycle.mjs';
import { MemoryRuleError } from '../src/core/errors.mjs';
import { stableStringify } from '../src/core/idempotency.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';

const NOW = '2026-12-27T04:00:00.000Z';
const LATER = '2027-03-26T04:00:00.000Z';
const REVIEW_AT = '2027-01-26T04:00:00.000Z';

const HER_WORDS = '渡鸦真的记得住人脸吗？我想知道能记多久。';
const WHY_INTERESTING = '我想知道渡鸦能记多久';
const WHY_NOW = '这一轮她自己问起';
const GAP = Object.freeze({
  known: ['渡鸦会认人'],
  missing: '能记多久',
  guesses: ['也许几个月'],
});
const APPRAISAL_WORDS = '原来能记好几年，不过实验只有 12 只鸟';
const CANDIDATE = Object.freeze({
  kind: 'semantic',
  gist: '渡鸦能记住人脸，实验记录持续数年',
});

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function openRequest(overrides = {}) {
  return {
    opKey: 'op-open-1',
    turnId: 'turn-1',
    channelId: 'owner:desk',
    herWords: HER_WORDS,
    whyInteresting: WHY_INTERESTING,
    gap: { known: [...GAP.known], missing: GAP.missing, guesses: [...GAP.guesses] },
    whyNow: WHY_NOW,
    ...overrides,
  };
}

function appraiseRequest(questionId, overrides = {}) {
  return {
    opKey: 'op-appraise-1',
    questionId,
    herWords: APPRAISAL_WORDS,
    curious: true,
    decision: 'commit',
    scores: { useful: 0.9, interesting: 0.8, novel: 0.7, credible: 0.6 },
    candidate: { ...CANDIDATE },
    ...overrides,
  };
}

/**
 * In-memory fake of the store port documented at the top of write-service.mjs.
 * It mirrors the Repository API shape (sync methods, camelCase rows, sync
 * executeOperation callback with JSON-round-tripped id-only receipts and the
 * architecture's STALE conflict code), but uses plain Maps and never touches
 * disk. A real Repository integration test also lives at the end of this file.
 */
class FakeStore {
  constructor() {
    this.interests = new Map();
    this.questions = new Map();
    this.inquiries = new Map();
    this.evidence = new Map();
    this.appraisals = new Map();
    this.records = new Map();
    this.audits = new Map();
    this.encounters = new Map();
    this.recordEvidence = new Map();
    this.operations = new Map();
    this.meta = new Map();
    this.doNotMentions = new Map();
  }

  #snapshot() {
    return {
      interests: structuredClone(this.interests),
      questions: structuredClone(this.questions),
      inquiries: structuredClone(this.inquiries),
      evidence: structuredClone(this.evidence),
      appraisals: structuredClone(this.appraisals),
      records: structuredClone(this.records),
      audits: structuredClone(this.audits),
      encounters: structuredClone(this.encounters),
      recordEvidence: structuredClone(this.recordEvidence),
      operations: structuredClone(this.operations),
      meta: structuredClone(this.meta),
      doNotMentions: structuredClone(this.doNotMentions),
    };
  }

  #restore(snapshot) {
    Object.assign(this, snapshot);
  }

  #insert(map, row) {
    if (map.has(row.id)) throw new MemoryRuleError('INVALID', `duplicate id ${row.id}`);
    map.set(row.id, clone(row));
    return clone(row);
  }

  #get(map, id) {
    return map.has(id) ? clone(map.get(id)) : null;
  }

  #update(map, id, patch) {
    if (!map.has(id)) return null;
    const next = { ...map.get(id), ...clone(patch) };
    map.set(id, next);
    return clone(next);
  }

  executeOperation(request, fn) {
    if (request === null || typeof request !== 'object' || Array.isArray(request)) {
      throw new MemoryRuleError('INVALID', 'executeOperation: request must be an object');
    }
    const { opKey, method, payload } = request;
    if (typeof opKey !== 'string' || opKey.trim().length === 0) {
      throw new MemoryRuleError('INVALID', 'executeOperation: opKey must be a non-empty string');
    }
    if (typeof method !== 'string' || method.trim().length === 0) {
      throw new MemoryRuleError('INVALID', 'executeOperation: method must be a non-empty string');
    }
    if (typeof fn !== 'function') {
      throw new MemoryRuleError('INVALID', 'executeOperation: fn must be a function');
    }
    const payloadKey = stableStringify({ method, payload });
    const existing = this.operations.get(opKey);
    if (existing) {
      if (existing.method !== method || existing.payloadKey !== payloadKey) {
        throw new MemoryRuleError(
          'STALE',
          `opKey ${JSON.stringify(opKey)} was already used with a different method or payload (OPKEY_CONFLICT)`,
        );
      }
      return { replayed: true, result: clone(existing.result) };
    }

    const snapshot = this.#snapshot();
    let result;
    try {
      result = fn(this);
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        throw new MemoryRuleError('INVALID', 'executeOperation: fn must be synchronous');
      }
      result = result === undefined ? null : JSON.parse(JSON.stringify(result));
      // Repository's safeResultSummary drops non-id prose fields (detail).
      if (result !== null && typeof result === 'object' && !Array.isArray(result)) {
        delete result.detail;
      }
    } catch (error) {
      this.#restore(snapshot);
      throw error;
    }
    this.operations.set(opKey, { method, payloadKey, result: clone(result) });
    return { replayed: false, result: clone(result) };
  }

  insertInterest(interest) { return this.#insert(this.interests, interest); }
  getInterest(id) { return this.#get(this.interests, id); }
  updateInterest(id, patch) { return this.#update(this.interests, id, patch); }

  insertQuestion(question) { return this.#insert(this.questions, question); }
  getQuestion(id) { return this.#get(this.questions, id); }
  updateQuestion(id, patch) { return this.#update(this.questions, id, patch); }

  insertInquiry(inquiry) { return this.#insert(this.inquiries, inquiry); }
  getInquiry(id) { return this.#get(this.inquiries, id); }

  insertEvidence(evidence) { return this.#insert(this.evidence, evidence); }
  getEvidence(id) { return this.#get(this.evidence, id); }
  listEvidenceForQuestion(questionId) {
    return [...this.evidence.values()]
      .filter((row) => row.questionId === questionId)
      .map((row) => clone(row));
  }

  insertAppraisal(appraisal) { return this.#insert(this.appraisals, appraisal); }
  getAppraisal(id) { return this.#get(this.appraisals, id); }
  updateAppraisal(id, patch) { return this.#update(this.appraisals, id, patch); }

  insertRecord(record) { return this.#insert(this.records, record); }
  getRecord(id) { return this.#get(this.records, id); }
  getRecordWithEvidence(id) {
    const record = this.#get(this.records, id);
    if (!record) return null;
    return { ...record, evidenceIds: this.listRecordEvidence(id) };
  }

  linkRecordEvidence(recordId, evidenceIds) {
    const ids = typeof evidenceIds === 'string' ? [evidenceIds] : evidenceIds;
    const current = this.recordEvidence.get(recordId) ?? [];
    for (const id of ids) if (!current.includes(id)) current.push(id);
    this.recordEvidence.set(recordId, [...current]);
    return [...current];
  }

  listRecordEvidence(recordId) {
    return [...(this.recordEvidence.get(recordId) ?? [])];
  }

  insertAudit(audit) { return this.#insert(this.audits, audit); }

  getMeta(key) { return this.meta.has(key) ? this.meta.get(key) : null; }
  setMeta(key, value) { this.meta.set(key, value); return { key, value }; }
  listMeta() { return Object.fromEntries(this.meta); }

  insertDoNotMention(entry) { return this.#insert(this.doNotMentions, entry); }
  getDoNotMention(id) { return this.#get(this.doNotMentions, id); }

  insertEncounter(encounter) { return this.#insert(this.encounters, encounter); }
  getEncounter(id) { return this.#get(this.encounters, id); }
  updateEncounter(id, patch) { return this.#update(this.encounters, id, patch); }

  findLiveQuestionByInterest({ interestId, herWords, whyInteresting, states } = {}) {
    const live = states ?? ['open', 'in_check'];
    for (const question of this.questions.values()) {
      if (!live.includes(question.state)) continue;
      if (interestId !== undefined) {
        if (question.interestId === interestId) return clone(question);
        continue;
      }
      const interest = this.interests.get(question.interestId);
      if (
        interest
        && interest.herWords === herWords
        && interest.whyInteresting === whyInteresting
      ) {
        return clone(question);
      }
    }
    return null;
  }
}

function seedEvidence(store, questionId, overrides = {}) {
  const id = overrides.id ?? `ev_${store.evidence.size + 1}`;
  return store.insertEvidence({
    id,
    questionId,
    inquiryId: overrides.inquiryId ?? null,
    kind: 'web',
    url: `https://example.test/${id}`,
    title: 'Raven study',
    quote: `Ravens remember faces (${id}).`,
    accessedAt: '2026-12-20T00:00:00.000Z',
    verification: 'snapshot_verified',
    snapshotHash: `hash-${id}`,
    snapshotRef: `snap-${id}`,
    sourceRef: null,
    credibility: 0.5,
    staleAt: null,
    supersedes: null,
    state: 'active',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  });
}

function seedInquiry(store, questionId, overrides = {}) {
  const id = overrides.id ?? 'inquiry_1';
  return store.insertInquiry({
    id,
    questionId,
    trigger: 'manual',
    state: 'ready',
    budget: { search: 2, fetch: 3 },
    used: { search: 0, fetch: 0 },
    steps: [],
    policyVersion: 'test-policy-v1',
    startedAt: NOW,
    endedAt: null,
    stopReason: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  });
}

function seedEncounter(store, overrides = {}) {
  const id = overrides.id ?? `enc_${store.encounters.size + 1}`;
  return store.insertEncounter({
    id,
    sourceKind: 'world_look',
    sourceRef: 'world-seen-1',
    occurredAt: NOW,
    observedCue: '一只没见过的虫',
    contextSnippet: null,
    entityKeys: [],
    noveltySignal: {
      unfamiliarity: 1,
      surprise: 0.8,
      partialFamiliarity: 0,
      learnability: 0.4,
      cost: 0.1,
    },
    state: 'noticed',
    ttlAt: '2026-12-28T04:00:00.000Z',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  });
}

function createHarness(options = {}) {
  const store = new FakeStore();
  let seq = 0;
  const policyCalls = [];
  const countingPolicy = (evidence, context) => {
    policyCalls.push({ evidence: clone(evidence), context: clone(context) });
    const confidence = evidence.length === 0 ? 0.3 : evidence.length === 1 ? 0.5 : 0.7;
    return { confidence, recommendedState: 'provisional', state: 'provisional' };
  };
  const serviceOptions = {
    store,
    now: () => options.now ?? NOW,
    newId: (prefix) => `${prefix}_${String(++seq).padStart(3, '0')}`,
    policyVersion: 'test-policy-v1',
  };
  if (options.useDefaultConfidence !== true) {
    serviceOptions.confidencePolicy = options.confidencePolicy ?? countingPolicy;
  }
  const service = createWriteService(serviceOptions);
  return { store, service, policyCalls };
}

function auditsWithAction(store, action) {
  return [...store.audits.values()].filter((audit) => audit.action === action);
}

// ---------------------------------------------------------------------------
// open_question
// ---------------------------------------------------------------------------

test('open_question: creates Interest + OpenQuestion with validated gap and herWords', () => {
  const { service, store } = createHarness();
  const res = service.openQuestion(openRequest({
    fromEventIds: ['evt-1', 'evt-2'],
  }));

  assert.equal(res.ok, true);
  assert.equal(res.deduped, false);
  assert.equal(res.replayed, false);
  assert.equal(res.question.state, 'open');
  assert.equal(res.question.text, HER_WORDS);
  assert.equal(res.question.herWords, HER_WORDS);
  assert.deepEqual(res.question.gap, GAP);
  assert.equal(res.question.whyNow, WHY_NOW);
  assert.equal(res.question.origin, 'conversation');
  assert.equal(res.question.originRef, null);
  assert.equal(res.question.interestId, res.interest.id);
  assert.equal(res.interest.state, 'open');
  assert.equal(res.interest.herWords, HER_WORDS);
  assert.equal(res.interest.whyInteresting, WHY_INTERESTING);
  assert.deepEqual(res.interest.fromEventIds, ['evt-1', 'evt-2']);
  assert.equal(res.interest.reopenedFrom, null);
  assert.equal(res.interest.seenAt, NOW);
  assert.equal(res.interest.createdAt, NOW);
  assert.equal(res.question.createdAt, NOW);
  assert.equal(res.question.updatedAt, NOW);

  assert.equal(store.interests.size, 1);
  assert.equal(store.questions.size, 1);
  assert.equal(store.records.size, 0);
  assert.equal(store.appraisals.size, 0);
  assert.equal(auditsWithAction(store, WRITE_SERVICE_AUDIT.QUESTION_OPENED).length, 1);
});

test('open_question: rejects blank herWords, missing gap.missing, missing whyNow, bad origin, non-desk', () => {
  const { service, store } = createHarness();

  let res = service.openQuestion(openRequest({ opKey: 'op-a', herWords: '   ' }));
  assert.equal(res.ok, false);
  assert.equal(res.code, WRITE_SERVICE_CODES.NO_HER_WORDS);

  res = service.openQuestion(openRequest({ opKey: 'op-b', gap: { known: [], missing: '  ', guesses: [] } }));
  assert.equal(res.ok, false);
  assert.equal(res.code, WRITE_SERVICE_CODES.INVALID);

  res = service.openQuestion(openRequest({ opKey: 'op-c', gap: null }));
  assert.equal(res.code, WRITE_SERVICE_CODES.INVALID);

  res = service.openQuestion(openRequest({ opKey: 'op-d', whyNow: '' }));
  assert.equal(res.code, WRITE_SERVICE_CODES.INVALID);

  res = service.openQuestion(openRequest({ opKey: 'op-e', origin: 'telepathy' }));
  assert.equal(res.code, WRITE_SERVICE_CODES.INVALID);

  res = service.openQuestion(openRequest({ opKey: 'op-f', fromEventIds: 'evt-1' }));
  assert.equal(res.code, WRITE_SERVICE_CODES.INVALID);

  res = service.openQuestion(openRequest({ opKey: 'op-g', channelId: 'group:room-1' }));
  assert.equal(res.ok, false);
  assert.equal(res.code, WRITE_SERVICE_CODES.NOT_OWNER);

  assert.equal(store.interests.size, 0);
  assert.equal(store.questions.size, 0);
});

test('open_question: origin=encounter needs a real noticed unexpired Encounter, then marks it sparked', () => {
  const options = { now: NOW };
  const { service, store } = createHarness(options);

  let res = service.openQuestion(openRequest({ opKey: 'op-e1', origin: 'encounter', curious: true }));
  assert.equal(res.ok, false);
  assert.equal(res.code, WRITE_SERVICE_CODES.INVALID);
  assert.equal(store.questions.size, 0);

  res = service.openQuestion(openRequest({
    opKey: 'op-e-missing',
    curious: true,
    origin: 'encounter',
    originEncounterId: 'encounter-does-not-exist',
  }));
  assert.equal(res.ok, false);
  assert.equal(res.code, WRITE_SERVICE_CODES.INVALID);
  assert.equal(store.questions.size, 0);
  assert.equal(store.operations.has('op-e-missing'), false, 'rolled back, no cached receipt');

  seedEncounter(store, { id: 'enc_42' });
  res = service.openQuestion(openRequest({
    opKey: 'op-e2',
    curious: true,
    origin: 'encounter',
    originEncounterId: 'enc_42',
  }));
  assert.equal(res.ok, true);
  assert.equal(res.question.origin, 'encounter');
  assert.equal(res.question.originRef, 'enc_42');
  assert.equal(res.question.originEncounterId, 'enc_42');
  assert.equal(store.getEncounter('enc_42').state, 'sparked');

  // The Encounter already sparked: it cannot spawn another question.
  res = service.openQuestion(openRequest({
    opKey: 'op-e2-again',
    curious: true,
    origin: 'encounter',
    originEncounterId: 'enc_42',
    herWords: '同一只虫，再来一题。',
  }));
  assert.equal(res.ok, false);
  assert.equal(res.code, WRITE_SERVICE_CODES.INVALID);

  seedEncounter(store, { id: 'enc_43' });
  res = service.openQuestion(openRequest({
    opKey: 'op-e3',
    curious: true,
    origin: 'encounter',
    originRef: 'enc_43',
    herWords: '另一只鸟也有同样的习惯吗？',
  }));
  assert.equal(res.ok, false);
  assert.equal(res.code, WRITE_SERVICE_CODES.DAILY_LIMIT);
  assert.equal(store.getEncounter('enc_43').state, 'noticed');

  // Next UTC day the one-per-day encounter allowance is available again.
  options.now = '2026-12-28T01:00:00.000Z';
  res = service.openQuestion(openRequest({
    opKey: 'op-e3-next-day',
    curious: true,
    origin: 'encounter',
    originRef: 'enc_43',
    herWords: '另一只鸟也有同样的习惯吗？',
  }));
  assert.equal(res.ok, true);
  assert.equal(res.question.originRef, 'enc_43');
  assert.equal(res.question.originEncounterId, 'enc_43');
  assert.equal(store.getEncounter('enc_43').state, 'sparked');

  seedEncounter(store, { id: 'enc_expired', ttlAt: NOW });
  res = service.openQuestion(openRequest({
    opKey: 'op-e-expired',
    curious: true,
    origin: 'encounter',
    originEncounterId: 'enc_expired',
    herWords: '过期的邂逅不算数。',
  }));
  assert.equal(res.code, WRITE_SERVICE_CODES.INVALID);
  assert.equal(store.getEncounter('enc_expired').state, 'noticed');

  seedEncounter(store, { id: 'enc_ignored', state: 'ignored' });
  res = service.openQuestion(openRequest({
    opKey: 'op-e-ignored',
    curious: true,
    origin: 'encounter',
    originEncounterId: 'enc_ignored',
    herWords: '被忽略的邂逅也不能开题。',
  }));
  assert.equal(res.code, WRITE_SERVICE_CODES.INVALID);

  res = service.openQuestion(openRequest({
    opKey: 'op-e4',
    curious: true,
    origin: 'encounter',
    originEncounterId: 'enc_44',
    originRef: 'enc_other',
    herWords: '两个来源打架时不算数。',
  }));
  assert.equal(res.code, WRITE_SERVICE_CODES.INVALID);

  // "curiosity" is accepted as a friendly alias for the default origin.
  res = service.openQuestion(openRequest({
    opKey: 'op-e5',
    origin: 'curiosity',
    herWords: '顺着好奇心再开一题。',
  }));
  assert.equal(res.ok, true);
  assert.equal(res.question.origin, 'conversation');
  assert.equal(res.question.originRef, null);
});

test('open_question: a live question for the same herWords + whyInteresting is reused (deduped)', () => {
  const { service, store } = createHarness();
  const first = service.openQuestion(openRequest());
  const second = service.openQuestion(openRequest({ opKey: 'op-open-2' }));

  assert.equal(second.ok, true);
  assert.equal(second.deduped, true);
  assert.equal(second.question.id, first.question.id);
  assert.equal(second.interest.id, first.interest.id);
  assert.equal(store.questions.size, 1);
  assert.equal(store.interests.size, 1);

  const differentInterest = service.openQuestion(openRequest({
    opKey: 'op-open-3',
    whyInteresting: '另一个为什么想知道的理由',
  }));
  assert.equal(differentInterest.ok, true);
  assert.equal(differentInterest.deduped, false);
  assert.notEqual(differentInterest.question.id, first.question.id);
  assert.equal(store.questions.size, 2);
  assert.equal(store.interests.size, 2);

  // Same opKey + same payload replays through the store's idempotency layer.
  const replay = service.openQuestion(openRequest());
  assert.equal(replay.replayed, true);
  assert.equal(replay.deduped, false);
  assert.equal(replay.question.id, first.question.id);
  assert.equal(store.questions.size, 2);
});

// ---------------------------------------------------------------------------
// appraise_and_commit: passing the curiosity gate
// ---------------------------------------------------------------------------

test('appraise_and_commit: pass writes Appraisal + candidate MemoryRecord + evidence link', () => {
  const { service, store, policyCalls } = createHarness();
  const opened = service.openQuestion(openRequest());
  const questionId = opened.question.id;
  const evidence = seedEvidence(store, questionId);

  const res = service.appraiseAndCommit(appraiseRequest(questionId, { opKey: 'op-commit' }));

  assert.equal(res.ok, true);
  assert.equal(res.entry, 'curiosity');
  assert.equal(res.replayed, false);
  assert.equal(res.questionId, questionId);
  assert.equal(res.question.state, 'open');
  assert.equal(res.interest.state, 'open');
  assert.equal(res.questionId, res.appraisal.questionId);
  assert.equal(res.appraisal.herWords, APPRAISAL_WORDS);
  assert.equal(res.appraisal.curious, true);
  assert.equal(res.appraisal.resolved, false);
  assert.equal(res.appraisal.decision, 'commit');
  assert.equal(res.appraisal.inquiryId, null);
  assert.equal(res.appraisal.source, 'her-self-report');
  assert.equal(res.appraisal.at, NOW);
  assert.deepEqual(res.appraisal.scores, {
    useful: 0.9,
    interesting: 0.8,
    novel: 0.7,
    credible: 0.6,
  });
  assert.deepEqual(res.appraisal.candidate, CANDIDATE);

  assert.equal(res.record.entry, 'curiosity');
  assert.equal(res.record.kind, 'semantic');
  assert.equal(res.record.domain, 'world');
  assert.equal(res.record.gist, CANDIDATE.gist);
  assert.equal(res.record.herWords, APPRAISAL_WORDS);
  assert.equal(res.record.state, 'provisional');
  assert.equal(res.record.confidence, 0.5);
  assert.equal(res.appraisal.confidenceAfter, 0.5);
  assert.equal(res.appraisal.recordId, res.recordId);
  assert.equal(res.record.fromQuestionId, questionId);
  assert.deepEqual(res.record.evidenceIds, [evidence.id]);
  assert.deepEqual(store.listRecordEvidence(res.recordId), [evidence.id]);
  assert.equal(res.record.curiosityState, 'fresh');
  assert.equal(res.record.lastTouchedAt, NOW);
  assert.equal(res.record.touchCount, 0);
  assert.deepEqual(res.record.touchKinds, []);
  assert.equal(res.record.downgradedAt, null);
  assert.equal(res.record.validFrom, NOW);
  assert.equal(res.record.createdAt, NOW);
  assert.equal(res.record.updatedAt, NOW);
  assert.equal(res.record.scope, 'owner:desk');
  assert.equal(res.record.policyVersion, 'test-policy-v1');
  assert.equal(res.record.paused, false);
  assert.equal(res.record.pinned, false);
  assert.equal(res.record.sensitivity, 'none');
  assert.equal(res.record.anchorKind, null);
  assert.equal(res.record.ownerConfirmed, false);
  assert.equal(res.record.reviewAt, null);

  assert.equal(store.records.size, 1);
  assert.equal(store.appraisals.size, 1);
  assert.equal(store.getAppraisal(res.appraisalId).recordId, res.recordId);
  assert.equal(store.getAppraisal(res.appraisalId).confidenceAfter, 0.5);
  assert.equal(auditsWithAction(store, WRITE_SERVICE_AUDIT.APPRAISAL_RECORDED).length, 1);
  assert.equal(auditsWithAction(store, WRITE_SERVICE_AUDIT.RECORD_CREATED).length, 1);

  assert.equal(policyCalls.length, 1);
  assert.deepEqual(policyCalls[0].evidence.map((item) => item.id), [evidence.id]);
  assert.equal(policyCalls[0].context.entry, 'curiosity');
  assert.equal(policyCalls[0].context.questionId, questionId);
  assert.equal(policyCalls[0].context.inquiryId, null);
  assert.equal(policyCalls[0].context.allowActive, false);
});

test('appraise_and_commit: decision skip/park/retry never vetoes a gated write; only commit adopts candidate', () => {
  for (const [decision, questionState, interestState] of [
    ['skip', 'open', 'open'],
    ['park', 'parked', 'open'],
    ['retry', 'in_check', 'probing'],
  ]) {
    const { service, store } = createHarness();
    const opened = service.openQuestion(openRequest());
    const questionId = opened.question.id;
    const words = `虽然 decision=${decision}，我还是好奇。`;

    const res = service.appraiseAndCommit(appraiseRequest(questionId, {
      opKey: `op-${decision}`,
      herWords: words,
      decision,
      candidate: { kind: 'semantic', gist: '这个候选不该被采纳' },
    }));

    assert.equal(res.ok, true, decision);
    assert.equal(res.record.entry, 'curiosity', decision);
    assert.equal(res.record.kind, 'episodic', decision);
    assert.equal(res.record.gist, words, decision);
    assert.equal(res.record.herWords, words, decision);
    assert.equal(store.records.size, 1, decision);
    assert.equal(store.appraisals.size, 1, decision);
    assert.equal(store.getAppraisal(res.appraisalId).candidate.gist, '这个候选不该被采纳');
    assert.equal(store.getQuestion(questionId).state, questionState, decision);
    assert.equal(store.getInterest(opened.interest.id).state, interestState, decision);
  }

  // decision=commit with no candidate also writes only the "she was curious" record.
  {
    const { service, store } = createHarness();
    const opened = service.openQuestion(openRequest());
    const res = service.appraiseAndCommit({
      opKey: 'op-commit-no-candidate',
      questionId: opened.question.id,
      herWords: '我只是好奇，没有结论。',
      curious: true,
      decision: 'commit',
    });
    assert.equal(res.ok, true);
    assert.equal(res.record.kind, 'episodic');
    assert.equal(res.record.gist, '我只是好奇，没有结论。');
    assert.equal(res.record.herWords, '我只是好奇，没有结论。');
    assert.equal(store.records.size, 1);
  }
});

test('appraise_and_commit: resolved=true moves Question and Interest to answered', () => {
  const { service, store } = createHarness();
  const opened = service.openQuestion(openRequest());
  const res = service.appraiseAndCommit(appraiseRequest(opened.question.id, {
    opKey: 'op-resolved',
    decision: 'skip',
    resolved: true,
  }));

  assert.equal(res.ok, true);
  assert.equal(res.record.entry, 'curiosity');
  assert.equal(store.getQuestion(opened.question.id).state, 'answered');
  assert.equal(store.getInterest(opened.interest.id).state, 'answered');
  assert.equal(res.question.state, 'answered');
  assert.equal(res.interest.state, 'answered');
});

test('appraise_and_commit: terminal answered/retired questions are rejected and cannot reopen', () => {
  const { service, store } = createHarness();
  const opened = service.openQuestion(openRequest());
  const answered = service.appraiseAndCommit(appraiseRequest(opened.question.id, {
    opKey: 'op-answer',
    resolved: true,
  }));
  assert.equal(answered.ok, true);
  assert.equal(store.getQuestion(opened.question.id).state, 'answered');
  const appraisalCount = store.appraisals.size;
  const recordCount = store.records.size;

  const again = service.appraiseAndCommit(appraiseRequest(opened.question.id, {
    opKey: 'op-answer-again',
    herWords: '我又想追问了。',
    decision: 'skip',
  }));
  assert.equal(again.ok, false);
  assert.equal(again.code, WRITE_SERVICE_CODES.INVALID);
  assert.equal(again.question.state, 'answered');
  assert.equal(store.getQuestion(opened.question.id).state, 'answered');
  assert.equal(store.getInterest(opened.interest.id).state, 'answered');
  assert.equal(store.appraisals.size, appraisalCount);
  assert.equal(store.records.size, recordCount);

  store.updateQuestion(opened.question.id, { state: 'retired' });
  const retired = service.appraiseAndCommit(appraiseRequest(opened.question.id, {
    opKey: 'op-retired-again',
    herWords: '这道题已经撤回了。',
    decision: 'skip',
  }));
  assert.equal(retired.ok, false);
  assert.equal(retired.code, WRITE_SERVICE_CODES.INVALID);
  assert.equal(store.getQuestion(opened.question.id).state, 'retired');
  assert.equal(store.appraisals.size, appraisalCount);
  assert.equal(store.records.size, recordCount);
});

test('appraise_and_commit: parked and in_check are legal source states (not terminal)', () => {
  for (const decision of ['park', 'retry']) {
    const { service, store } = createHarness();
    const opened = service.openQuestion(openRequest());
    const first = service.appraiseAndCommit(appraiseRequest(opened.question.id, {
      opKey: `op-${decision}-first`,
      herWords: '先放一下。',
      decision,
    }));
    assert.equal(first.ok, true, decision);
    const midState = decision === 'park' ? 'parked' : 'in_check';
    assert.equal(store.getQuestion(opened.question.id).state, midState, decision);

    const second = service.appraiseAndCommit(appraiseRequest(opened.question.id, {
      opKey: `op-${decision}-second`,
      herWords: '现在想明白了。',
      decision: 'commit',
      resolved: true,
    }));
    assert.equal(second.ok, true, decision);
    assert.equal(store.getQuestion(opened.question.id).state, 'answered', decision);
    assert.equal(store.getInterest(opened.interest.id).state, 'answered', decision);
  }
});

// ---------------------------------------------------------------------------
// appraise_and_commit: gate failures still archive the Appraisal
// ---------------------------------------------------------------------------

test('appraise_and_commit: curious=false archives Appraisal + audit but writes no record', () => {
  const { service, store, policyCalls } = createHarness();
  const opened = service.openQuestion(openRequest());
  const res = service.appraiseAndCommit(appraiseRequest(opened.question.id, {
    opKey: 'op-not-curious',
    curious: false,
    herWords: '我现在不太想知道了。',
  }));

  assert.equal(res.ok, false);
  assert.equal(res.entry, 'curiosity');
  assert.equal(res.code, WRITE_SERVICE_CODES.NOT_CURIOUS);
  assert.equal(res.appraisal.curious, false);
  assert.equal(res.appraisal.herWords, '我现在不太想知道了。');
  assert.equal(res.appraisal.recordId, null);
  assert.equal(res.appraisal.confidenceAfter, null);
  assert.equal(res.appraisal.decision, 'commit');
  assert.equal(store.appraisals.size, 1);
  assert.equal(store.getAppraisal(res.appraisalId).id, res.appraisal.id);
  assert.equal(store.getAppraisal(res.appraisalId).recordId, null);
  assert.equal(store.records.size, 0);
  assert.equal(auditsWithAction(store, WRITE_SERVICE_AUDIT.APPRAISAL_RECORDED).length, 1);
  assert.equal(auditsWithAction(store, WRITE_SERVICE_AUDIT.WRITE_GATE_REJECTED).length, 1);
  assert.equal(auditsWithAction(store, WRITE_SERVICE_AUDIT.RECORD_CREATED).length, 0);
  assert.equal(policyCalls.length, 0);
  assert.equal(store.getQuestion(opened.question.id).state, 'open');
  assert.equal(store.getInterest(opened.interest.id).state, 'open');
});

test('appraise_and_commit: curious=true + blank herWords archives Appraisal then NO_HER_WORDS', () => {
  const { service, store, policyCalls } = createHarness();
  const opened = service.openQuestion(openRequest());

  const res = service.appraiseAndCommit(appraiseRequest(opened.question.id, {
    opKey: 'op-blank-words',
    herWords: '   ',
    decision: 'skip',
  }));
  assert.equal(res.ok, false);
  assert.equal(res.code, WRITE_SERVICE_CODES.NO_HER_WORDS);
  assert.equal(res.appraisal.curious, true);
  assert.equal(res.appraisal.herWords, '   ');
  assert.equal(res.appraisal.recordId, null);
  assert.equal(res.appraisal.confidenceAfter, null);
  assert.equal(store.appraisals.size, 1);
  assert.equal(store.records.size, 0);
  assert.equal(policyCalls.length, 0);
  assert.equal(auditsWithAction(store, WRITE_SERVICE_AUDIT.WRITE_GATE_REJECTED).length, 1);

  // Missing curious (not strictly true) is also archived, still no record.
  const missingCurious = service.appraiseAndCommit({
    opKey: 'op-missing-curious',
    questionId: opened.question.id,
    herWords: '我挺好奇的。',
    decision: 'commit',
  });
  assert.equal(missingCurious.ok, false);
  assert.equal(missingCurious.code, WRITE_SERVICE_CODES.NOT_CURIOUS);
  assert.equal(store.appraisals.size, 2);
  assert.equal(store.records.size, 0);
});

test('appraise_and_commit: inquiryId is optional and, when present, must match the question', () => {
  const { service, store } = createHarness();
  const opened = service.openQuestion(openRequest());
  const questionId = opened.question.id;

  const withoutInquiry = service.appraiseAndCommit(appraiseRequest(questionId, {
    opKey: 'op-no-inquiry',
  }));
  assert.equal(withoutInquiry.ok, true);
  assert.equal(withoutInquiry.appraisal.inquiryId, null);

  seedInquiry(store, questionId, { id: 'inquiry_ok' });
  const withInquiry = service.appraiseAndCommit(appraiseRequest(questionId, {
    opKey: 'op-with-inquiry',
    inquiryId: 'inquiry_ok',
  }));
  assert.equal(withInquiry.ok, true);
  assert.equal(withInquiry.appraisal.inquiryId, 'inquiry_ok');

  const before = store.appraisals.size;
  const missing = service.appraiseAndCommit(appraiseRequest(questionId, {
    opKey: 'op-unknown-inquiry',
    inquiryId: 'inquiry_missing',
  }));
  assert.equal(missing.ok, false);
  assert.equal(missing.code, WRITE_SERVICE_CODES.INVALID);
  assert.equal(store.appraisals.size, before);

  const other = service.openQuestion(openRequest({
    opKey: 'op-other-question',
    herWords: '另一个问题也要开。',
  }));
  seedInquiry(store, other.question.id, { id: 'inquiry_other' });
  const mismatched = service.appraiseAndCommit(appraiseRequest(questionId, {
    opKey: 'op-mismatched-inquiry',
    inquiryId: 'inquiry_other',
  }));
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.code, WRITE_SERVICE_CODES.INVALID);
  assert.equal(store.appraisals.size, before);
});

test('appraise_and_commit: client-supplied confidence / confidenceAfter is rejected', () => {
  const { service, store } = createHarness();
  const opened = service.openQuestion(openRequest());

  for (const [index, field] of ['confidence', 'confidenceAfter'].entries()) {
    const res = service.appraiseAndCommit(appraiseRequest(opened.question.id, {
      opKey: `op-client-confidence-${index}`,
      [field]: 0.99,
    }));
    assert.equal(res.ok, false, field);
    assert.equal(res.code, WRITE_SERVICE_CODES.INVALID, field);
  }
  assert.equal(store.appraisals.size, 0);
  assert.equal(store.records.size, 0);
});

test('appraise_and_commit: extra fields from the other gate cannot bypass curiosity', () => {
  const { service, store } = createHarness();
  const opened = service.openQuestion(openRequest());

  const res = service.appraiseAndCommit({
    opKey: 'op-anchor-fields-only',
    entry: 'curiosity',
    questionId: opened.question.id,
    herWords: '我明明说了挺好奇的。',
    decision: 'commit',
    // All anchor-gate fields present and valid; still not a curiosity gate pass.
    anchorKind: 'safety',
    anchorSourceRef: 'owner-msg-1',
    ownerConfirmed: true,
    reviewAt: REVIEW_AT,
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, WRITE_SERVICE_CODES.NOT_CURIOUS);
  assert.equal(store.records.size, 0);
  assert.equal(store.appraisals.size, 1);
  assert.equal(auditsWithAction(store, WRITE_SERVICE_AUDIT.WRITE_GATE_REJECTED).length, 1);

  // Anchor side: curious=true + herWords do not substitute for owner confirmation.
  const anchorRes = service.recordAnchor({
    opKey: 'op-curious-fields-only',
    entry: 'anchor',
    anchorKind: 'preference',
    gist: '别用太多术语',
    anchorSourceRef: 'owner-msg-2',
    ownerConfirmed: false,
    reviewAt: REVIEW_AT,
    curious: true,
    herWords: '我非常好奇。',
  });
  assert.equal(anchorRes.ok, false);
  assert.equal(anchorRes.code, ANCHOR_GATE_CODES.OWNER_CONFIRMATION_REQUIRED);
  assert.equal(store.records.size, 0);

  const unknown = service.appraiseAndCommit({
    opKey: 'op-unknown-entry',
    entry: 'other',
    questionId: opened.question.id,
    curious: true,
    herWords: '好奇',
    decision: 'commit',
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, WRITE_SERVICE_CODES.UNKNOWN_ENTRY);
  assert.equal(store.appraisals.size, 1);

  const wrongEntry = service.recordAnchor({
    opKey: 'op-record-anchor-wrong-entry',
    entry: 'curiosity',
    anchorKind: 'preference',
    gist: '别用太多术语',
    anchorSourceRef: 'owner-msg-2',
    ownerConfirmed: true,
    reviewAt: REVIEW_AT,
  });
  assert.equal(wrongEntry.ok, false);
  assert.equal(wrongEntry.code, WRITE_SERVICE_CODES.UNKNOWN_ENTRY);
  assert.equal(store.records.size, 0);
});

// ---------------------------------------------------------------------------
// anchor gate entry
// ---------------------------------------------------------------------------

test('record_anchor: valid anchor writes entry=anchor without curious or Appraisal and ignores decay', () => {
  const { service, store } = createHarness();
  const res = service.appraiseAndCommit({
    entry: 'anchor',
    opKey: 'op-anchor-ok',
    anchorKind: 'preference',
    gist: '别用太多术语',
    herWords: '别用太多术语，真的。',
    anchorSourceRef: 'owner-msg-42',
    ownerConfirmed: true,
    reviewAt: REVIEW_AT,
    pinned: true,
    sensitivity: 'none',
  });

  assert.equal(res.ok, true);
  assert.equal(res.entry, 'anchor');
  assert.equal(res.replayed, false);
  assert.equal(res.record.entry, 'anchor');
  assert.equal(res.record.kind, 'episodic');
  assert.equal(res.record.domain, 'world');
  assert.equal(res.record.gist, '别用太多术语');
  assert.equal(res.record.herWords, '别用太多术语，真的。');
  assert.equal(res.record.anchorKind, 'preference');
  assert.equal(res.record.anchorSourceRef, 'owner-msg-42');
  assert.equal(res.record.ownerConfirmed, true);
  assert.equal(res.record.reviewAt, REVIEW_AT);
  assert.equal(res.record.pinned, true);
  assert.equal(res.record.sensitivity, 'none');
  assert.equal(res.record.state, 'provisional');
  assert.equal(res.record.confidence, 0.3);
  assert.deepEqual(res.record.evidenceIds, []);
  assert.equal(res.record.fromQuestionId, null);
  assert.equal(res.record.createdAt, NOW);
  assert.equal(store.records.size, 1);
  assert.equal(store.appraisals.size, 0);
  assert.equal(store.questions.size, 0);
  assert.equal(auditsWithAction(store, WRITE_SERVICE_AUDIT.ANCHOR_RECORDED).length, 1);
  assert.equal(Object.hasOwn(res.record, 'belief'), false);

  // anchor is excluded by entry, not by its curiosityState field: 90 days later
  // applyDecay leaves it exactly where it was, with no touch either.
  const decayed = applyDecay(res.record, { now: LATER });
  assert.equal(decayed.curiosityState, res.record.curiosityState);
  assert.equal(decayed.curiosityState, 'fresh');
  assert.equal(decayed.lastTouchedAt, NOW);
  assert.equal(decayed.touchCount, 0);

  // herWords is optional on the anchor entry; absent -> null (gist still rules).
  const noWords = service.recordAnchor({
    opKey: 'op-anchor-no-words',
    anchorKind: 'preference',
    gist: '别用太多术语',
    anchorSourceRef: 'owner-msg-43',
    ownerConfirmed: true,
    reviewAt: REVIEW_AT,
  });
  assert.equal(noWords.ok, true);
  assert.equal(noWords.record.herWords, null);
  assert.equal(noWords.record.entry, 'anchor');
  assert.equal(noWords.record.anchorKind, 'preference');
  assert.equal(store.records.size, 2);
  assert.equal(store.appraisals.size, 0);
});

test('record_anchor: rejects invalid anchorKind / source / confirmation / reviewAt / gist', () => {
  const { service, store } = createHarness();
  const base = {
    anchorKind: 'preference',
    gist: '别用太多术语',
    anchorSourceRef: 'owner-msg-7',
    ownerConfirmed: true,
    reviewAt: REVIEW_AT,
  };
  const cases = [
    [{ anchorKind: 'preference_typo' }, ANCHOR_GATE_CODES.INVALID_ANCHOR_KIND],
    [{ anchorSourceRef: '   ' }, ANCHOR_GATE_CODES.ANCHOR_SOURCE_REQUIRED],
    [{ anchorSourceRef: undefined }, ANCHOR_GATE_CODES.ANCHOR_SOURCE_REQUIRED],
    [{ ownerConfirmed: false }, ANCHOR_GATE_CODES.OWNER_CONFIRMATION_REQUIRED],
    [{ ownerConfirmed: undefined }, ANCHOR_GATE_CODES.OWNER_CONFIRMATION_REQUIRED],
    [{ reviewAt: undefined }, ANCHOR_GATE_CODES.INVALID_REVIEW_AT],
    [{ reviewAt: 'not-a-date' }, ANCHOR_GATE_CODES.INVALID_REVIEW_AT],
    [{ reviewAt: NOW }, ANCHOR_GATE_CODES.REVIEW_AT_NOT_FUTURE],
    [{ reviewAt: '2026-12-01' }, ANCHOR_GATE_CODES.REVIEW_AT_NOT_FUTURE],
    [{ gist: '   ' }, WRITE_SERVICE_CODES.INVALID],
    [{ sensitivity: 'unknown' }, WRITE_SERVICE_CODES.INVALID],
    [{ pinned: 'yes' }, WRITE_SERVICE_CODES.INVALID],
  ];

  for (const [index, [patch, expectedCode]] of cases.entries()) {
    const res = service.recordAnchor({ ...base, ...patch, opKey: `op-anchor-bad-${index}` });
    assert.equal(res.ok, false, `case ${index}`);
    assert.equal(res.entry, 'anchor', `case ${index}`);
    assert.equal(res.code, expectedCode, `case ${index}`);
  }
  assert.equal(store.records.size, 0);
  assert.equal(store.appraisals.size, 0);
  assert.equal(auditsWithAction(store, WRITE_SERVICE_AUDIT.ANCHOR_REJECTED).length, cases.length);

  // A valid request after a series of rejections still goes through.
  const ok = service.recordAnchor({ ...base, opKey: 'op-anchor-after-bad' });
  assert.equal(ok.ok, true);
  assert.equal(store.records.size, 1);
});

// ---------------------------------------------------------------------------
// evidence / confidence
// ---------------------------------------------------------------------------

test('evidence link: active evidence is linked and passed to the policy; non-active is excluded', () => {
  const { service, store, policyCalls } = createHarness();
  const opened = service.openQuestion(openRequest());
  const questionId = opened.question.id;
  const ev1 = seedEvidence(store, questionId);
  const ev2 = seedEvidence(store, questionId);
  const stale = seedEvidence(store, questionId, { state: 'stale' });

  const res = service.appraiseAndCommit(appraiseRequest(questionId, {
    opKey: 'op-evidence-link',
    decision: 'skip',
  }));
  assert.equal(res.ok, true);
  assert.equal(res.record.kind, 'episodic');
  assert.deepEqual(res.record.evidenceIds, [ev1.id, ev2.id]);
  assert.deepEqual(store.listRecordEvidence(res.recordId), [ev1.id, ev2.id]);
  assert.equal(res.record.confidence, 0.7);
  assert.equal(res.appraisal.confidenceAfter, 0.7);
  assert.equal(policyCalls.length, 1);
  assert.deepEqual(policyCalls[0].evidence.map((item) => item.id), [ev1.id, ev2.id]);
  assert.equal(policyCalls[0].evidence.some((item) => item.id === stale.id), false);
  assert.equal(store.getEvidence(stale.id).state, 'stale');
});

test('confidence: the default M1-08 computeConfidence policy gives 0.3 / provisional when there is no evidence', () => {
  const { service, store } = createHarness({ useDefaultConfidence: true });
  const opened = service.openQuestion(openRequest());
  const res = service.appraiseAndCommit(appraiseRequest(opened.question.id, {
    opKey: 'op-default-confidence',
  }));

  assert.equal(res.ok, true);
  assert.equal(res.record.evidenceIds.length, 0);
  assert.equal(res.record.confidence, 0.3);
  assert.equal(res.record.state, 'provisional');
  assert.equal(res.appraisal.confidenceAfter, 0.3);
  assert.equal(store.records.size, 1);
});

test('confidence: a throwing policy rolls back everything; the same opKey retry then succeeds', () => {
  let broken = true;
  let policyCalls = 0;
  const { service, store } = createHarness({
    confidencePolicy: () => {
      policyCalls += 1;
      if (broken) throw new Error('transient policy failure');
      return { confidence: 0.3, recommendedState: 'provisional' };
    },
  });
  const opened = service.openQuestion(openRequest());
  const auditCountAfterOpen = store.audits.size;
  const request = appraiseRequest(opened.question.id, {
    opKey: 'op-policy-failure',
    resolved: true,
  });

  const failed = service.appraiseAndCommit(request);
  assert.equal(failed.ok, false);
  assert.equal(failed.code, WRITE_SERVICE_CODES.UNAVAILABLE);
  assert.equal(failed.replayed, false);
  assert.equal(policyCalls, 1);

  // Nothing from the failed attempt may commit: no Appraisal, no record, no
  // state transition, no audit and no completed opKey receipt.
  assert.equal(store.getQuestion(opened.question.id).state, 'open');
  assert.equal(store.getInterest(opened.interest.id).state, 'open');
  assert.equal(store.appraisals.size, 0);
  assert.equal(store.records.size, 0);
  assert.equal(store.audits.size, auditCountAfterOpen);
  assert.equal(store.operations.has('op-policy-failure'), false);

  broken = false;
  const retried = service.appraiseAndCommit(request);
  assert.equal(retried.ok, true);
  assert.equal(retried.replayed, false);
  assert.equal(policyCalls, 2);
  assert.equal(store.getQuestion(opened.question.id).state, 'answered');
  assert.equal(store.getInterest(opened.interest.id).state, 'answered');
  assert.equal(store.appraisals.size, 1);
  assert.equal(store.records.size, 1);

  // And a replay of the successful attempt no longer runs the policy.
  const replay = service.appraiseAndCommit(request);
  assert.equal(replay.replayed, true);
  assert.equal(replay.recordId, retried.recordId);
  assert.equal(policyCalls, 2);
});

// ---------------------------------------------------------------------------
// opKey idempotency / conflict
// ---------------------------------------------------------------------------

test('opKey: same appraise payload replays the original result with no duplicate rows', () => {
  const { service, store } = createHarness();
  const opened = service.openQuestion(openRequest());
  const request = appraiseRequest(opened.question.id, { opKey: 'op-idem' });

  const first = service.appraiseAndCommit(request);
  const auditCount = store.audits.size;
  const second = service.appraiseAndCommit(request);

  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);
  assert.equal(second.recordId, first.recordId);
  assert.equal(second.appraisalId, first.appraisalId);
  assert.deepEqual(second.record, first.record);
  assert.deepEqual(second.appraisal, first.appraisal);
  assert.equal(store.records.size, 1);
  assert.equal(store.appraisals.size, 1);
  assert.equal(store.audits.size, auditCount);

  const conflict = service.appraiseAndCommit({ ...request, herWords: '换了载荷就不行。' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, WRITE_SERVICE_CODES.STALE);
  assert.equal(store.records.size, 1);
  assert.equal(store.appraisals.size, 1);
});

test('opKey: a rejected appraisal is also replayed (Appraisal kept exactly once)', () => {
  const { service, store } = createHarness();
  const opened = service.openQuestion(openRequest());
  const request = appraiseRequest(opened.question.id, {
    opKey: 'op-rejected-idem',
    curious: false,
    herWords: '不太想知道。',
  });

  const first = service.appraiseAndCommit(request);
  const second = service.appraiseAndCommit(request);

  assert.equal(first.ok, false);
  assert.equal(first.code, WRITE_SERVICE_CODES.NOT_CURIOUS);
  assert.equal(second.replayed, true);
  assert.equal(second.code, WRITE_SERVICE_CODES.NOT_CURIOUS);
  assert.equal(second.appraisalId, first.appraisalId);
  assert.equal(store.appraisals.size, 1);
  assert.equal(store.records.size, 0);
});

test('opKey: an anchor request replays once and conflicts on a different payload', () => {
  const { service, store } = createHarness();
  const request = {
    opKey: 'op-anchor-idem',
    anchorKind: 'commitment',
    gist: '周五三点前提醒面试',
    anchorSourceRef: 'owner-msg-9',
    ownerConfirmed: true,
    reviewAt: REVIEW_AT,
  };
  const first = service.recordAnchor(request);
  const second = service.recordAnchor(request);
  assert.equal(first.ok, true);
  assert.equal(second.replayed, true);
  assert.equal(second.recordId, first.recordId);
  assert.equal(store.records.size, 1);

  const conflict = service.recordAnchor({ ...request, gist: '改成四点吧' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, WRITE_SERVICE_CODES.STALE);
  assert.equal(store.records.size, 1);
});

test('confidence: allowActive=false refuses a policy that tries to recommend active', () => {
  const { service, store } = createHarness({
    confidencePolicy: () => ({ confidence: 0.99, recommendedState: 'active' }),
  });
  const opened = service.openQuestion(openRequest());
  const res = service.appraiseAndCommit(appraiseRequest(opened.question.id, {
    opKey: 'op-active-refused',
  }));
  assert.equal(res.ok, false);
  assert.equal(res.code, WRITE_SERVICE_CODES.UNAVAILABLE);
  assert.equal(store.appraisals.size, 0);
  assert.equal(store.records.size, 0);
  assert.equal(store.getQuestion(opened.question.id).state, 'open');
});

test('record_anchor: client-supplied confidence / confidenceAfter is rejected too', () => {
  const { service, store } = createHarness();
  const base = {
    anchorKind: 'preference',
    gist: '别用太多术语',
    anchorSourceRef: 'owner-msg-7',
    ownerConfirmed: true,
    reviewAt: REVIEW_AT,
  };
  for (const [index, field] of ['confidence', 'confidenceAfter'].entries()) {
    const res = service.recordAnchor({ ...base, opKey: `op-anchor-conf-${index}`, [field]: 0.99 });
    assert.equal(res.ok, false, field);
    assert.equal(res.code, WRITE_SERVICE_CODES.INVALID, field);
  }
  assert.equal(store.records.size, 0);
});

// ---------------------------------------------------------------------------
// real Repository integration: in-memory SQLite (no on-disk DB, no config)
// ---------------------------------------------------------------------------

function createRealHarness(t, options = {}) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  let seq = 0;
  const service = createWriteService({
    store: repo,
    now: () => NOW,
    newId: (prefix) => `${prefix}_r${++seq}`,
    ...options,
  });
  return { db, repo, service };
}

test('real Repository integration: open -> appraise -> replay -> anchor', (t) => {
  const { db, repo, service } = createRealHarness(t);

  const opened = service.openQuestion(openRequest({ opKey: 'real-open' }));
  assert.equal(opened.ok, true);
  assert.equal(opened.question.herWords, HER_WORDS);
  assert.equal(repo.getQuestion(opened.question.id).state, 'open');
  assert.equal(repo.getInterest(opened.interest.id).state, 'open');

  const request = appraiseRequest(opened.question.id, { opKey: 'real-appraise' });
  const appraised = service.appraiseAndCommit(request);
  assert.equal(appraised.ok, true);
  assert.equal(appraised.record.entry, 'curiosity');
  assert.equal(appraised.record.gist, CANDIDATE.gist);
  assert.equal(appraised.record.confidence, 0.3); // default computeConfidence, no evidence
  assert.equal(appraised.record.state, 'provisional');
  assert.equal(appraised.record.curiosityState, 'fresh');
  assert.equal(appraised.appraisal.recordId, appraised.recordId);
  assert.equal(repo.getRecordWithEvidence(appraised.recordId).herWords, APPRAISAL_WORDS);
  assert.equal(repo.getAppraisal(appraised.appraisalId).confidenceAfter, 0.3);

  // The stored receipt is ids/codes/flags only - never herWords or gist.
  const row = db
    .prepare('SELECT result_json AS resultJson FROM aw_idempotency WHERE op_key = ?')
    .get('real-appraise');
  assert.ok(row && typeof row.resultJson === 'string');
  assert.equal(row.resultJson.includes(APPRAISAL_WORDS), false);
  assert.equal(row.resultJson.includes(CANDIDATE.gist), false);
  const receipt = JSON.parse(row.resultJson);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.entry, 'curiosity');
  assert.equal(receipt.recordId, appraised.recordId);
  assert.equal(receipt.appraisalId, appraised.appraisalId);
  assert.equal(receipt.questionId, opened.question.id);
  assert.equal('record' in receipt, false);
  assert.equal('appraisal' in receipt, false);

  const replay = service.appraiseAndCommit(request);
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.recordId, appraised.recordId);
  assert.equal(replay.appraisalId, appraised.appraisalId);
  assert.deepEqual(replay.record, appraised.record);
  assert.deepEqual(replay.appraisal, appraised.appraisal);
  assert.equal(replay.question.state, 'open');
  assert.equal(repo.findRecords({}).length, 1);
  assert.equal(repo.findAppraisals({}).length, 1);

  const anchor = service.recordAnchor({
    opKey: 'real-anchor',
    anchorKind: 'preference',
    gist: '别用太多术语',
    anchorSourceRef: 'owner-msg-real',
    ownerConfirmed: true,
    reviewAt: REVIEW_AT,
    pinned: true,
  });
  assert.equal(anchor.ok, true);
  assert.equal(anchor.entry, 'anchor');
  const anchorRow = repo.getRecord(anchor.recordId);
  assert.equal(anchorRow.entry, 'anchor');
  assert.equal(anchorRow.anchorKind, 'preference');
  assert.equal(anchorRow.anchorSourceRef, 'owner-msg-real');
  assert.equal(anchorRow.ownerConfirmed, true);
  assert.equal(anchorRow.reviewAt, REVIEW_AT);
  assert.equal(anchorRow.pinned, true);
  assert.equal(anchorRow.confidence, 0.7);
  assert.equal(anchorRow.state, 'provisional');
  assert.deepEqual(anchor.record.evidenceIds, []);
  assert.equal(repo.findAppraisals({}).length, 1);
  assert.equal(repo.findRecords({}).length, 2);
});

test('real Repository integration: unknown encounter is INVALID with no question and no receipt', (t) => {
  const { repo, service } = createRealHarness(t);
  const res = service.openQuestion(openRequest({
    opKey: 'real-encounter-missing',
    curious: true,
    origin: 'encounter',
    originEncounterId: 'encounter-does-not-exist',
  }));
  assert.equal(res.ok, false);
  assert.equal(res.code, WRITE_SERVICE_CODES.INVALID);
  assert.equal(repo.findQuestions({}).length, 0);
  assert.equal(repo.getIdempotency('real-encounter-missing'), null);
});

test('real Repository integration: a noticed Encounter opens a question and becomes sparked', (t) => {
  const { repo, service } = createRealHarness(t);
  const encounter = repo.insertEncounter({
    id: 'encounter_real_1',
    sourceKind: 'world_look',
    sourceRef: 'world-1',
    occurredAt: NOW,
    observedCue: '一只没见过的虫',
    contextSnippet: null,
    entityKeys: [],
    noveltySignal: {
      unfamiliarity: 1,
      surprise: 0.8,
      partialFamiliarity: 0,
      learnability: 0.4,
      cost: 0.1,
    },
    state: 'noticed',
    ttlAt: '2026-12-28T04:00:00.000Z',
    createdAt: NOW,
    updatedAt: NOW,
  });
  const res = service.openQuestion(openRequest({
    opKey: 'real-encounter-ok',
    curious: true,
    origin: 'encounter',
    originEncounterId: encounter.id,
  }));
  assert.equal(res.ok, true);
  assert.equal(res.question.origin, 'encounter');
  assert.equal(res.question.originRef, encounter.id);
  assert.equal(res.question.originEncounterId, encounter.id);
  assert.equal(repo.getEncounter(encounter.id).state, 'sparked');
  assert.equal(repo.findQuestions({}).length, 1);
});

test('real Repository integration: confidence throw rolls back and the same opKey retries', (t) => {
  let broken = true;
  let calls = 0;
  const { repo, service } = createRealHarness(t, {
    confidencePolicy: () => {
      calls += 1;
      if (broken) throw new Error('transient policy failure');
      return { confidence: 0.3, recommendedState: 'provisional' };
    },
  });
  const opened = service.openQuestion(openRequest({ opKey: 'real-rollback-open' }));
  const request = appraiseRequest(opened.question.id, {
    opKey: 'real-rollback-appraise',
    resolved: true,
  });

  const failed = service.appraiseAndCommit(request);
  assert.equal(failed.ok, false);
  assert.equal(failed.code, WRITE_SERVICE_CODES.UNAVAILABLE);
  assert.equal(calls, 1);
  assert.equal(repo.getQuestion(opened.question.id).state, 'open');
  assert.equal(repo.getInterest(opened.interest.id).state, 'open');
  assert.equal(repo.findAppraisals({}).length, 0);
  assert.equal(repo.findRecords({}).length, 0);
  assert.equal(repo.getIdempotency('real-rollback-appraise'), null);

  broken = false;
  const retried = service.appraiseAndCommit(request);
  assert.equal(retried.ok, true);
  assert.equal(retried.replayed, false);
  assert.equal(calls, 2);
  assert.equal(repo.getQuestion(opened.question.id).state, 'answered');
  assert.equal(repo.findAppraisals({}).length, 1);
  assert.equal(repo.findRecords({}).length, 1);
  assert.equal(repo.getAppraisal(retried.appraisalId).recordId, retried.recordId);

  const replay = service.appraiseAndCommit(request);
  assert.equal(replay.replayed, true);
  assert.equal(replay.recordId, retried.recordId);
  assert.equal(calls, 2);
});

test('real Repository integration: a new appraisal attempt needs a new opKey (inquiryId is not an opKey); inquiryId stays optional', (t) => {
  const { repo, service } = createRealHarness(t);
  const opened = service.openQuestion(openRequest({ opKey: 'real-attempt-open' }));
  const started = service.beginInquiry({
    opKey: 'real-attempt-begin',
    questionId: opened.question.id,
    trigger: 'manual',
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  const inquiryId = started.inquiryId;

  // Old convention: opKey derived from inquiryId. The first attempt succeeds ...
  const first = service.appraiseAndCommit(appraiseRequest(opened.question.id, {
    opKey: inquiryId,
    inquiryId,
    decision: 'retry',
  }));
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.appraisal.inquiryId, inquiryId);

  // ... but a second attempt reusing that key has a changed payload -> STALE.
  const reused = service.appraiseAndCommit(appraiseRequest(opened.question.id, {
    opKey: inquiryId,
    inquiryId,
    decision: 'commit',
    resolved: true,
  }));
  assert.equal(reused.ok, false);
  assert.equal(reused.code, WRITE_SERVICE_CODES.STALE);
  assert.equal(repo.findRecords({}).length, 1);

  // A fresh attempt (new opKey) is accepted; inquiryId is optional in the same real repo.
  const second = service.appraiseAndCommit(appraiseRequest(opened.question.id, {
    opKey: 'real-attempt-2',
    decision: 'commit',
    resolved: true,
  }));
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.appraisal.inquiryId, null);
  assert.equal(repo.getQuestion(opened.question.id).state, 'answered');
  assert.equal(repo.findRecords({}).length, 2);
});
