import test from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { createWriteService } from '../src/services/write-service.mjs';
import { createContradictionService } from '../src/services/contradiction-service.mjs';
import { createInquiryService } from '../src/services/inquiry-service.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { POLICY_VERSION } from '../src/core/constants.mjs';

// Round-7 bug hunt only. Every service uses a fixed clock and an in-memory
// Repository so the rule/isolation checks stay valid.
const T0 = '2026-12-27T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';
let seq = 0;
const op = (label) => `m15r7-${label}-${++seq}`;

function seedQuestion(repo, overrides = {}) {
  const n = ++seq;
  const interestId = `interest_r7_${n}`;
  const questionId = `question_r7_${n}`;
  const herWords = overrides.herWords
    ?? `第${n}个问题：渡鸦真的记得住人脸吗？我想知道能记多久。`;
  const text = overrides.text ?? `渡鸦能记住人脸多久（${n}）？`;
  repo.insertInterest({
    id: interestId,
    herWords,
    whyInteresting: `想知道答案（${n}）`,
    fromEventIds: [],
    state: 'open',
    seenAt: T0,
    reopenedFrom: null,
    createdAt: T0,
    updatedAt: T0,
  });
  repo.insertQuestion({
    id: questionId,
    interestId,
    text,
    herWords,
    gap: { known: [], missing: '能记多久', guesses: [] },
    expectedInfoGain: null,
    learnability: null,
    cost: null,
    whyNow: '此刻想问',
    origin: 'conversation',
    originRef: null,
    state: 'open',
    askCount: 0,
    lastShownTurnId: null,
    nextReviewAt: null,
    createdAt: T0,
    updatedAt: T0,
  });
  return { interestId, questionId, herWords, text };
}

function addEvidence(repo, questionId) {
  const id = `evidence_r7_${++seq}`;
  repo.insertInquiry({
    id: `inquiry_r7_evidence_${id}`,
    questionId,
    trigger: 'manual',
    state: 'done',
    policyVersion: POLICY_VERSION,
    startedAt: T0,
    createdAt: T0,
    updatedAt: T0,
  });
  repo.insertEvidence({
    id,
    questionId,
    inquiryId: `inquiry_r7_evidence_${id}`,
    kind: 'web',
    url: `https://example.test/r7/${id}`,
    title: `r7 title ${id}`,
    quote: `r7 quote ${id}`,
    accessedAt: T0,
    verification: 'attested_by_her',
    credibility: 0.5,
    state: 'active',
    createdAt: T0,
    updatedAt: T0,
  });
  return id;
}

function makeWorld(t) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => T0 });
  t.after(() => repo.close());
  const write = createWriteService({ store: repo, now: () => T0 });
  const contra = createContradictionService({ repository: repo, now: () => T0 });
  return { db, repo, write, contra };
}

function newQuestion(w) {
  const n = ++seq;
  const out = w.write.openQuestion({
    opKey: op('question'),
    herWords: `第${n}个问题：渡鸦真的记得住人脸吗？我想知道能记多久。`,
    whyInteresting: `想知道答案（${n}）`,
    gap: { known: [], missing: '能记多久', guesses: [] },
    whyNow: '此刻想问',
    origin: 'conversation',
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  return {
    question: out.question,
    questionId: out.questionId,
    interestId: out.interestId,
  };
}

function newRecord(w, options = {}) {
  const question = options.question ?? newQuestion(w);
  if (options.evidence) addEvidence(w.repo, question.questionId);
  const out = w.write.appraiseAndCommit({
    opKey: op('appraise'),
    questionId: question.questionId,
    herWords: `她原话（${++seq}）：原来如此。`,
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: `冲突测试事实（${seq}）` },
    resolved: options.resolved ?? true,
    ...(options.conflictsWith ? { conflictsWith: options.conflictsWith } : {}),
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  return { question, questionId: question.questionId, ...out };
}

function openContradiction(w) {
  const oldRecord = newRecord(w);
  const question = newQuestion(w);
  const newRecordOut = newRecord(w, {
    question,
    resolved: true,
    conflictsWith: [oldRecord.recordId],
  });
  assert.ok(newRecordOut.contradictionId, JSON.stringify(newRecordOut));
  return { oldRecord, newRecord: newRecordOut, contradictionId: newRecordOut.contradictionId };
}

function makeDescriptor(sessionId) {
  const ledger = [{ id: sessionId, context: { channelId: OWNER_DESK } }];
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:r7-wiring',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'r7-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => true,
    isPaused: () => false,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => id === sessionId,
    sessions: () => ledger,
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r7-request' }),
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

// ---------------------------------------------------------------------------
// M15-09: the handle must pass the authenticated sessionId to the sanitizer.
// ---------------------------------------------------------------------------

test('r7-1 handle search sends the authenticated sessionId in the query: sanitizer loses session context', (t) => {
  const SESSION = 'cs-742915-orbital-zebra';
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => T0 });
  const calls = [];
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => T0,
    searchTransport: (request) => {
      calls.push(structuredClone(request));
      return { ok: true, items: [] };
    },
  });
  t.after(() => {
    try {
      provider.close();
    } finally {
      repo.close();
    }
  });
  const handle = provider.registerConsumer(makeDescriptor(SESSION));
  const bound = handle.bindSession(SESSION, { channelId: OWNER_DESK });
  assert.equal(bound.ok, true, JSON.stringify(bound));

  const question = seedQuestion(repo);
  const started = handle.internal.begin_inquiry({
    sessionId: SESSION,
    context: { channelId: OWNER_DESK },
    opKey: op('begin'),
    questionId: question.questionId,
    trigger: 'manual',
  });
  assert.equal(started.ok, true, JSON.stringify(started));

  const out = handle.internal.curiosity_search({
    sessionId: SESSION,
    context: { channelId: OWNER_DESK },
    opKey: op('search'),
    inquiryId: started.inquiryId,
    query: SESSION,
  });

  assert.equal(out.ok, false, `session id must be blocked, got transport calls: ${JSON.stringify(calls)}`);
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------
// M15-09: synchronous transport may re-enter search (the only same-thread
// "concurrent" call); outside read-modify-write loses the inner reservation.
// ---------------------------------------------------------------------------

test('r7-2 re-entrant search loses budget counters and allows 3 paid transport calls with budget 2', (t) => {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => T0 });
  t.after(() => repo.close());
  const calls = [];
  let service;
  let inquiryId;
  let nested;
  service = createInquiryService({
    store: repo,
    now: () => T0,
    searchTransport: (request) => {
      calls.push(request.query);
      if (calls.length === 1) {
        nested = service.search({
          opKey: op('search-inner'),
          inquiryId,
          query: 'raven face recognition inner public query',
        });
      }
      return { ok: true, items: [] };
    },
  });
  const question = seedQuestion(repo);
  const started = service.beginInquiry({
    opKey: op('begin'),
    questionId: question.questionId,
    trigger: 'manual',
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  inquiryId = started.inquiryId;

  const outer = service.search({
    opKey: op('search-outer'),
    inquiryId,
    query: 'raven face recognition outer public query',
  });
  assert.ok(nested, 'the re-entrant search should return a result');
  const third = service.search({
    opKey: op('search-third'),
    inquiryId,
    query: 'raven face recognition third public query',
  });

  const successes = [outer, nested, third].filter((result) => result?.ok === true).length;
  assert.ok(successes <= 2, `at most 2 searches may succeed; got ${successes}`);
  assert.ok(calls.length <= 2, `budget=2 but transport was called ${calls.length} times`);
});

// ---------------------------------------------------------------------------
// M15-10: restore is an expiry transition, not a second active-gate bypass.
// ---------------------------------------------------------------------------

test('r7-3 restore turns an evidence-free expired provisional record active with reviewed=true', (t) => {
  const w = makeWorld(t);
  const made = newRecord(w);
  assert.equal(made.record.state, 'provisional');
  assert.equal(w.repo.listRecordEvidence(made.recordId).length, 0);

  w.repo.updateRecord(made.recordId, { expiresAt: T0 });
  const expired = w.contra.expireDue({ opKey: op('expire'), now: T0 });
  assert.ok(expired.expiredIds.includes(made.recordId), JSON.stringify(expired));
  assert.equal(w.repo.getRecord(made.recordId).state, 'expired');

  const restored = w.contra.restore({
    opKey: op('restore'),
    recordId: made.recordId,
    state: 'active',
    reviewed: true,
  });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.notEqual(
    w.repo.getRecord(made.recordId).state,
    'active',
    'restore must not promote a zero-evidence record to active without the confidence gate',
  );
});

test('r7-4 restore accepts an already-linked evidence id as the "new evidence" review signal', (t) => {
  const w = makeWorld(t);
  const question = newQuestion(w);
  const evidenceId = addEvidence(w.repo, question.questionId);
  const made = newRecord(w, { question, resolved: true });
  assert.deepEqual(w.repo.listRecordEvidence(made.recordId), [evidenceId]);

  w.repo.updateRecord(made.recordId, { expiresAt: T0 });
  assert.ok(w.contra.expireDue({ opKey: op('expire'), now: T0 }).expiredIds.includes(made.recordId));

  const restored = w.contra.restore({
    opKey: op('restore'),
    recordId: made.recordId,
    evidenceIds: [evidenceId],
  });
  assert.equal(restored.ok, false, 'reusing already-linked evidence must not satisfy the review gate');
  assert.equal(w.repo.getRecord(made.recordId).state, 'expired');
});

// ---------------------------------------------------------------------------
// M15-10: resolution state machine boundaries.
// ---------------------------------------------------------------------------

test('r7-5 resolve(dismissed) still accepts followUp and reopens the Interest, bypassing openFollowUp', (t) => {
  const w = makeWorld(t);
  const c = openContradiction(w);
  const dismissed = w.contra.resolve({
    opKey: op('dismiss'),
    contradictionId: c.contradictionId,
    resolution: 'dismissed',
  });
  assert.equal(dismissed.ok, true, JSON.stringify(dismissed));
  assert.equal(w.contra.openFollowUp({
    opKey: op('blocked-followup'),
    contradictionId: c.contradictionId,
    herWords: '另一个后来想到的问题',
    gap: { missing: '后来呢' },
    whyNow: '现在想问',
  }).ok, false, 'openFollowUp explicitly rejects a dismissed contradiction');

  const before = w.repo.findQuestions({}).length;
  const replay = w.contra.resolve({
    opKey: op('dismissed-followup'),
    contradictionId: c.contradictionId,
    resolution: 'dismissed',
    followUp: {
      herWords: '那么后来究竟发生了什么？',
      gap: { missing: '后来呢' },
      whyNow: '刚想到这个问题',
    },
  });
  assert.equal(replay.ok, false, 'dismissed contradiction must not open a follow-up through resolve');
  assert.equal(w.repo.findQuestions({}).length, before);
});

test('r7-6 supersede marks a disputed record superseded, leaving the open contradiction unresolvable', (t) => {
  const w = makeWorld(t);
  const c = openContradiction(w);
  const target = newRecord(w);
  const out = w.contra.supersede({
    opKey: op('supersede'),
    recordId: c.newRecord.recordId,
    supersededBy: target.recordId,
  });
  assert.equal(out.ok, false, 'a disputed record must only leave disputed via contradiction resolution');
  assert.equal(w.repo.getRecord(c.newRecord.recordId).state, 'disputed');
  assert.equal(w.repo.getContradiction(c.contradictionId).state, 'open');
});

test('r7-7 expireDue auto-opKey replay at the same now skips a record that became due after the first scan', (t) => {
  const w = makeWorld(t);
  const first = newRecord(w);
  w.repo.updateRecord(first.recordId, { expiresAt: T0 });
  const one = w.contra.expireDue({ now: T0 });
  assert.ok(one.expiredIds.includes(first.recordId), JSON.stringify(one));

  const second = newRecord(w);
  w.repo.updateRecord(second.recordId, { expiresAt: T0 });
  const two = w.contra.expireDue({ now: T0 });
  assert.equal(two.replayed, false, `a fresh sweep must not replay the old receipt: ${JSON.stringify(two)}`);
  assert.equal(w.repo.getRecord(second.recordId).state, 'expired');
});
