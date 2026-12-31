import test from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { createWriteService } from '../src/services/write-service.mjs';
import { createControlService } from '../src/services/control-service.mjs';
import { createAssociativeMemoryProvider, PROVIDER_ID } from '../src/provider/associative-memory-provider.mjs';
import { createFakeAssociativeMemoryService } from '../src/contract/fake-associative-memory-service.mjs';
import { loadAssociativeMemoryContract } from '../src/contract/fish-contract-loader.mjs';

// Round-4 independent bug hunt: only the M1-07 write/control/provider wiring.
// These assertions state the behaviour the design requires. They exposed five
// findings that were fixed by the builder during the audit; all five are now
// green on the frozen snapshot (see design/bug-hunt-m1-round4.md).
// All databases are in memory; no production data or files are touched.
const NOW = '2026-12-27T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSION = 'desk-1';
const NEUTRAL_HER_WORDS = '渡鸦真的记得住人脸吗？我想知道能记多久。';
const SENSITIVE_HER_WORDS = '最近总是焦虑失眠，情绪很低落。';
const SENSITIVE_GIST = '她最近焦虑失眠，情绪低落';

const loadedContract = await loadAssociativeMemoryContract();
const contractTest = loadedContract
  ? test
  : (name, fn) => test(name, { skip: 'real fish contract missing for the provider-level repro' }, fn);

function ownerReq(extra = {}) {
  return { sessionId: SESSION, context: { channelId: OWNER_DESK }, ...extra };
}

function makeHarness(t, options = {}) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  let sequence = 0;
  const newId = (prefix) => `${prefix}_r4_${++sequence}`;
  const write = createWriteService({ store: repo, now: () => NOW, newId, ...options });
  const control = createControlService({
    store: repo,
    now: () => NOW,
    newId,
    sensitiveCards: write.sensitiveCards,
  });
  return { db, repo, write, control };
}

function openQuestion(write, prefix) {
  const opened = write.openQuestion({
    opKey: `${prefix}-open`,
    herWords: NEUTRAL_HER_WORDS,
    whyInteresting: '这一轮她自己问起',
    gap: { missing: '能记多久' },
    whyNow: '这一轮她自己问起',
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  return opened.questionId;
}

function sensitiveAppraise(questionId, opKey, extra = {}) {
  return {
    opKey,
    questionId,
    herWords: SENSITIVE_HER_WORDS,
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: SENSITIVE_GIST },
    ...extra,
  };
}

test('R4-F1 global pause must block sensitive staging (no card, audit or pending-opKey receipt)', (t) => {
  const h = makeHarness(t);
  const questionId = openQuestion(h.write, 'r4-pause');
  const paused = h.control.pauseGlobal(ownerReq({ opKey: 'r4-pause-control' }));
  assert.equal(paused.ok, true, JSON.stringify(paused));
  const auditsBefore = h.repo.findAudits({}).length;

  const result = h.write.appraiseAndCommit(sensitiveAppraise(questionId, 'r4-paused-appraise'));

  assert.equal(
    result.ok,
    false,
    `global pause was bypassed by the sensitive gate: ${JSON.stringify({ code: result.code, pending: result.pending, cardId: result.cardId })}`,
  );
  assert.equal(result.code, 'NOT_OWNER');
  assert.equal(result.pending, undefined);
  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(h.control.listSensitiveCards(ownerReq({ pending: true })).count, 0);
  assert.equal(h.repo.findAudits({}).length, auditsBefore);
  assert.equal(h.repo.getIdempotency('r4-paused-appraise'), null);
});

test('R4-F2 resolveSensitiveCard opKey must not cache a retryable confidence failure as a final receipt', (t) => {
  const policy = { fail: true, calls: 0 };
  const h = makeHarness(t, {
    confidencePolicy: () => {
      policy.calls += 1;
      if (policy.fail) throw new Error('transient confidence outage');
      return { confidence: 0.8, recommendedState: 'provisional' };
    },
  });
  const questionId = openQuestion(h.write, 'r4-retry');
  const staged = h.write.appraiseAndCommit(sensitiveAppraise(questionId, 'r4-retry-write'));
  assert.equal(staged.pending, true, JSON.stringify(staged));
  assert.equal(policy.calls, 0, 'staging must not call the confidence policy');

  const resolveRequest = ownerReq({
    cardId: staged.cardId,
    action: 'accept',
    opKey: 'r4-retry-resolve',
  });
  const first = h.control.resolveSensitiveCard(resolveRequest);
  assert.equal(first.ok, false);
  assert.equal(first.code, 'UNAVAILABLE');
  assert.equal(first.replayed, false);
  assert.equal(h.repo.findRecords({}).length, 0);

  policy.fail = false;
  const retry = h.control.resolveSensitiveCard(resolveRequest);
  assert.equal(
    retry.ok,
    true,
    `same opKey replayed the cached transient failure: ${JSON.stringify({ code: retry.code, replayed: retry.replayed, status: retry.status })}`,
  );
  assert.equal(retry.replayed, false);
  assert.ok(retry.recordId);
  assert.equal(h.repo.findRecords({}).length, 1);
  assert.equal(h.control.getSensitiveCard(ownerReq({ cardId: staged.cardId })).card.status, 'accepted');
});

test('R4-F3 unknown sensitiveCategories text must not survive delete in card meta or the audit trail', (t) => {
  const h = makeHarness(t);
  const questionId = openQuestion(h.write, 'r4-raw');
  // The category field accepts arbitrary strings; its normalized value is
  // stored in card.categories and interpolated into every audit note.
  const raw = '抑郁症诊断书与身份证号110101199001011234';
  const staged = h.write.appraiseAndCommit({
    opKey: 'r4-raw-appraise',
    questionId,
    herWords: '今天阳光很好',
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: '今天天气不错' },
    sensitiveCategories: [raw],
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.pending, true);
  assert.equal(staged.card.categories.includes(raw), true);

  const deleted = h.control.resolveSensitiveCard(ownerReq({
    cardId: staged.cardId,
    action: 'delete',
  }));
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.equal(deleted.card.preview, null);
  assert.equal(h.repo.findRecords({}).length, 0);

  assert.equal(
    JSON.stringify(h.repo.findAudits({})).includes(raw),
    false,
    'am_audit still contains the caller-controlled "category" raw text after delete',
  );
  assert.equal(
    JSON.stringify(h.repo.listMeta()).includes(raw),
    false,
    'the terminal deleted card still stores the caller-controlled raw text in card.categories',
  );
});

contractTest('R4-F4 two different ownerId descriptors on one provider must not share/resolve cards', async (t) => {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  let sequence = 0;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => NOW,
    newId: (prefix) => `${prefix}_r4own_${++sequence}`,
  });

  const serviceA = await createFakeAssociativeMemoryService({
    loaded: loadedContract,
    ownerId: 'r4-owner-a',
    sessions: [{ id: 'r4-desk-a', channelId: OWNER_DESK }],
  });
  const serviceB = await createFakeAssociativeMemoryService({
    loaded: loadedContract,
    ownerId: 'r4-owner-b',
    sessions: [{ id: 'r4-desk-b', channelId: OWNER_DESK }],
  });
  const unregisterA = serviceA.registerProvider(provider);
  const unregisterB = serviceB.registerProvider(provider);
  t.after(() => unregisterA());
  t.after(() => unregisterB());
  const handleA = serviceA.connect(PROVIDER_ID);
  const handleB = serviceB.connect(PROVIDER_ID);
  for (const [service, handle] of [[serviceA, handleA], [serviceB, handleB]]) {
    const descriptor = service.descriptorFor(PROVIDER_ID);
    const requested = descriptor.requestConnection({ enabled: true });
    if (requested.pending) {
      assert.equal(service.confirmConnectionByOwner(requested.requestId).ok, true);
    }
    assert.equal(handle.status().connected, true);
  }
  const scopeA = { sessionId: 'r4-desk-a', context: { channelId: OWNER_DESK } };
  const scopeB = { sessionId: 'r4-desk-b', context: { channelId: OWNER_DESK } };
  assert.equal(handleA.bindSession(scopeA.sessionId, { channelId: OWNER_DESK }).ok, true);
  assert.equal(handleB.bindSession(scopeB.sessionId, { channelId: OWNER_DESK }).ok, true);

  const opened = handleA.write({
    ...scopeA,
    action: 'open_question',
    request: {
      opKey: 'r4-owner-open',
      herWords: NEUTRAL_HER_WORDS,
      whyInteresting: '这一轮她自己问起',
      gap: { missing: '能记多久' },
      whyNow: '这一轮她自己问起',
    },
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const staged = handleA.write({
    ...scopeA,
    action: 'appraise_and_commit',
    request: sensitiveAppraise(opened.questionId, 'r4-owner-appraise'),
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.pending, true, JSON.stringify(staged));

  const listedByB = handleB.internal.control.listSensitiveCards(scopeB);
  assert.equal(listedByB.ok, true, JSON.stringify(listedByB));
  const resolvedByB = handleB.internal.control.resolveSensitiveCard({
    ...scopeB,
    cardId: staged.cardId,
    action: 'accept',
  });
  assert.equal(
    listedByB.cards.some((card) => card.id === staged.cardId),
    false,
    `owner B can see owner A's pending card/preview: ${JSON.stringify(listedByB.cards.map((card) => ({ id: card.id, preview: card.preview })))}; B resolve: ${JSON.stringify({ ok: resolvedByB.ok, code: resolvedByB.code, recordId: resolvedByB.recordId })}`,
  );
  assert.equal(resolvedByB.ok, false, 'owner B must not be able to resolve owner A\'s sensitive card');
  assert.equal(repo.findRecords({}).length, 0);
});

contractTest('R4-F5 owner isolation must also cover a successful control opKey replay (same session id, two ownerIds)', async (t) => {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  let sequence = 0;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => NOW,
    newId: (prefix) => `${prefix}_r4replay_${++sequence}`,
  });
  const sharedSession = 'r4-shared-desk';
  const ownerSessions = [{ id: sharedSession, channelId: OWNER_DESK }];
  const serviceA = await createFakeAssociativeMemoryService({
    loaded: loadedContract,
    ownerId: 'r4-replay-owner-a',
    sessions: ownerSessions,
  });
  const serviceB = await createFakeAssociativeMemoryService({
    loaded: loadedContract,
    ownerId: 'r4-replay-owner-b',
    sessions: ownerSessions,
  });
  const unregisterA = serviceA.registerProvider(provider);
  const unregisterB = serviceB.registerProvider(provider);
  t.after(() => unregisterA());
  t.after(() => unregisterB());
  const handleA = serviceA.connect(PROVIDER_ID);
  const handleB = serviceB.connect(PROVIDER_ID);
  for (const [service, handle] of [[serviceA, handleA], [serviceB, handleB]]) {
    const descriptor = service.descriptorFor(PROVIDER_ID);
    const requested = descriptor.requestConnection({ enabled: true });
    if (requested.pending) {
      assert.equal(service.confirmConnectionByOwner(requested.requestId).ok, true);
    }
    assert.equal(handle.status().connected, true);
  }
  const scope = { sessionId: sharedSession, context: { channelId: OWNER_DESK } };
  assert.equal(handleA.bindSession(sharedSession, { channelId: OWNER_DESK }).ok, true);
  assert.equal(handleB.bindSession(sharedSession, { channelId: OWNER_DESK }).ok, true);

  const opened = handleA.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: 'r4-replay-open',
      herWords: NEUTRAL_HER_WORDS,
      whyInteresting: '这一轮她自己问起',
      gap: { missing: '能记多久' },
      whyNow: '这一轮她自己问起',
    },
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const staged = handleA.write({
    ...scope,
    action: 'appraise_and_commit',
    request: sensitiveAppraise(opened.questionId, 'r4-replay-appraise'),
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.pending, true, JSON.stringify(staged));
  const acceptedByA = handleA.internal.control.resolveSensitiveCard({
    ...scope,
    cardId: staged.cardId,
    action: 'accept',
    opKey: 'r4-replay-resolve',
  });
  assert.equal(acceptedByA.ok, true, JSON.stringify(acceptedByA));
  assert.equal(repo.findRecords({}).length, 1);

  // The shared store has a completed control receipt under the same opKey.
  // The outer payload does not contain ownerId, and hydrateSensitiveResult's
  // getCard/store.getRecord calls are not owner-scoped.
  const replayByB = handleB.internal.control.resolveSensitiveCard({
    ...scope,
    cardId: staged.cardId,
    action: 'accept',
    opKey: 'r4-replay-resolve',
  });
  assert.equal(
    replayByB.ok,
    false,
    `owner B replayed owner A's successful resolve receipt: ${JSON.stringify({
      replayed: replayByB.replayed,
      cardOwnerId: replayByB.card?.ownerId,
      recordGist: replayByB.record?.gist,
      recordId: replayByB.recordId,
    })}`,
  );
  assert.equal(replayByB.record, undefined, 'owner B must not receive owner A\'s hidden record body');
});
