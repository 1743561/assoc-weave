import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { newCuriosityRecord } from '../src/core/lifecycle.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import {
  buildTouchAttemptOpKey,
  createTouchService,
  strengthenedAssociationStrength,
  TOUCH_SERVICE_AUDIT,
} from '../src/services/touch-service.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';

const T0 = '2027-02-01T00:00:00.000Z';
const OLD = '2026-11-01T00:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSION = 'desk-1';
const OWNER_ID = 'touch-owner';

let seq = 0;
const nextId = (prefix) => `${prefix}_touch_${++seq}`;

function makeRepo(t) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => T0 });
  t.after(() => repo.close());
  return { db, repo };
}

function addRecord(repo, id, overrides = {}) {
  const record = newCuriosityRecord({
    id,
    now: T0,
    gist: '渡鸦能记住人脸，实验记录持续数年',
    herWords: '原来能记好几年，不过实验只有 12 只鸟',
    ...overrides,
  });
  delete record.evidenceIds;
  return repo.insertRecord(record);
}

function addChain(repo) {
  const n = ++seq;
  const interestId = `int_touch_${n}`;
  const questionId = `q_touch_${n}`;
  const inquiryId = `inq_touch_${n}`;
  const evidenceId = `ev_touch_${n}`;
  repo.insertInterest({
    id: interestId,
    herWords: '渡鸦能记多久',
    whyInteresting: '想知道答案',
    fromEventIds: [],
    state: 'open',
    seenAt: T0,
    createdAt: T0,
    updatedAt: T0,
  });
  repo.insertQuestion({
    id: questionId,
    interestId,
    text: '渡鸦能记多久',
    herWords: '渡鸦能记多久',
    gap: { known: [], missing: '能记多久', guesses: [] },
    whyNow: '此刻想问',
    origin: 'conversation',
    state: 'open',
    createdAt: T0,
    updatedAt: T0,
  });
  repo.insertInquiry({
    id: inquiryId,
    questionId,
    trigger: 'manual',
    policyVersion: 'v1.1',
    startedAt: T0,
    createdAt: T0,
    updatedAt: T0,
  });
  repo.insertEvidence({
    id: evidenceId,
    questionId,
    inquiryId,
    kind: 'said',
    quote: '一条逐字保存的证据',
    accessedAt: T0,
    verification: 'attested_by_her',
    credibility: 0.5,
    createdAt: T0,
    updatedAt: T0,
  });
  return { interestId, questionId, inquiryId, evidenceId };
}

function makeTouch(repo, options = {}) {
  return createTouchService({
    store: repo,
    now: () => T0,
    newId: nextId,
    ownerId: OWNER_ID,
    ...options,
  });
}

function req(overrides = {}) {
  return {
    sessionId: SESSION,
    attemptId: `att_${++seq}`,
    recordId: 'rec_touch',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-touch-1',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// service-level: apply / reject
// ---------------------------------------------------------------------------

test('self_recall success: fresh, lastTouchedAt, touchCount+1, touchKinds, attestation + touch/audit rows', (t) => {
  const { repo } = makeRepo(t);
  const before = addRecord(repo, 'rec_touch', {
    curiosityState: 'cooling',
    lastTouchedAt: OLD,
    touchCount: 2,
    touchKinds: ['explore', 'self_recall'],
    updatedAt: OLD,
  });
  const service = makeTouch(repo);

  const result = service.curiosityTouch(req({ attemptId: 'a-success-1' }));
  assert.equal(result.ok, true);
  assert.equal(result.applied, true);
  assert.equal(result.code, undefined);
  assert.equal(result.recordId, before.id);
  assert.equal(result.via, 'self_recall');
  assert.equal(result.attestation, 'self_report');
  assert.equal(result.curiosityState, 'fresh');
  assert.equal(result.lastTouchedAt, T0);
  assert.equal(result.touchCount, 3);
  assert.deepEqual(result.touchKinds, ['explore', 'self_recall', 'self_recall']);
  assert.equal(result.replayed, false);
  assert.equal(typeof result.touchId, 'string');

  const after = repo.getRecord(before.id);
  assert.equal(after.curiosityState, 'fresh');
  assert.equal(after.lastTouchedAt, T0);
  assert.equal(after.touchCount, 3);
  assert.deepEqual(after.touchKinds, ['explore', 'self_recall', 'self_recall']);
  assert.equal(after.updatedAt, T0);
  // every non-lifecycle field is intact
  assert.equal(after.confidence, before.confidence);
  assert.equal(after.importance, before.importance);
  assert.equal(after.storageStrength, before.storageStrength);
  assert.equal(after.retrievalStrength, before.retrievalStrength);
  assert.equal(after.gist, before.gist);
  assert.equal(after.herWords, before.herWords);
  assert.equal(after.state, before.state);

  const touches = repo.findTouches({ recordId: before.id });
  assert.equal(touches.length, 1);
  assert.equal(touches[0].id, result.touchId);
  assert.equal(touches[0].via, 'self_recall');
  assert.equal(touches[0].success, true);
  assert.equal(touches[0].attestation, 'self_report');
  assert.equal(touches[0].at, T0);
  assert.equal(touches[0].sourceRef, 'turn-touch-1');
  assert.equal(
    touches[0].opKey,
    buildTouchAttemptOpKey({ ownerId: OWNER_ID, sessionId: SESSION, attemptId: 'a-success-1' }),
  );

  const appliedAudits = repo.findAudits({ action: TOUCH_SERVICE_AUDIT.APPLIED });
  assert.equal(appliedAudits.length, 1);
  assert.equal(appliedAudits[0].objectId, before.id);
});

test('explore: inquiry / evidence in this turn context is instrumented; outside it is rejected', (t) => {
  const { repo } = makeRepo(t);
  const chain = addChain(repo);
  for (const id of ['rec_explore_inquiry', 'rec_explore_evidence', 'rec_explore_forged', 'rec_explore_noctx']) {
    addRecord(repo, id, { curiosityState: 'cooling', lastTouchedAt: OLD, touchCount: 1 });
  }
  const service = makeTouch(repo);

  const withInquiry = service.curiosityTouch(req({
    attemptId: 'a-explore-inquiry',
    recordId: 'rec_explore_inquiry',
    via: 'explore',
    sourceRef: 'read:inquiry',
    inquiryId: chain.inquiryId,
    inquiryIds: [chain.inquiryId],
  }));
  assert.equal(withInquiry.ok, true);
  assert.equal(withInquiry.applied, true);
  assert.equal(withInquiry.attestation, 'instrumented');
  assert.equal(repo.findTouches({ recordId: 'rec_explore_inquiry' })[0].inquiryId, chain.inquiryId);

  const withEvidence = service.curiosityTouch(req({
    attemptId: 'a-explore-evidence',
    recordId: 'rec_explore_evidence',
    via: 'explore',
    sourceRef: 'read:evidence',
    evidenceId: chain.evidenceId,
    evidenceIds: new Set([chain.evidenceId]),
  }));
  assert.equal(withEvidence.ok, true);
  assert.equal(withEvidence.applied, true);
  assert.equal(withEvidence.attestation, 'instrumented');
  assert.equal(repo.findTouches({ recordId: 'rec_explore_evidence' })[0].evidenceId, chain.evidenceId);

  const forgedBefore = structuredClone(repo.getRecord('rec_explore_forged'));
  const forged = service.curiosityTouch(req({
    attemptId: 'a-explore-forged',
    recordId: 'rec_explore_forged',
    via: 'explore',
    sourceRef: 'read:forged',
    inquiryId: chain.inquiryId,
    inquiryIds: [],
  }));
  assert.equal(forged.ok, true);
  assert.equal(forged.applied, false);
  assert.equal(forged.code, 'INQUIRY_NOT_IN_CONTEXT');
  assert.equal(repo.findTouches({ recordId: 'rec_explore_forged' }).length, 0);
  assert.deepEqual(repo.getRecord('rec_explore_forged'), forgedBefore);
  assert.equal(repo.getRecord('rec_explore_forged').curiosityState, 'cooling');

  const noContext = service.curiosityTouch(req({
    attemptId: 'a-explore-noctx',
    recordId: 'rec_explore_noctx',
    via: 'explore',
    sourceRef: 'read:noctx',
    inquiryId: chain.inquiryId,
  }));
  assert.equal(noContext.applied, false);
  assert.equal(noContext.code, 'INQUIRY_NOT_IN_CONTEXT');

  const neither = service.curiosityTouch(req({
    attemptId: 'a-explore-neither',
    recordId: 'rec_explore_noctx',
    via: 'explore',
    sourceRef: 'read:neither',
  }));
  assert.equal(neither.applied, false);
  assert.equal(neither.code, 'EXPLORE_REQUIRES_INQUIRY_OR_EVIDENCE');
  assert.equal(repo.getRecord('rec_explore_noctx').curiosityState, 'cooling');
});

test('injectedRecordIds（=this turn shownRecordIds）rejects self_recall without changing state; explore is not blocked', (t) => {
  const { repo } = makeRepo(t);
  const before = addRecord(repo, 'rec_injected', {
    curiosityState: 'cooling',
    lastTouchedAt: OLD,
    touchCount: 2,
    touchKinds: ['explore', 'self_recall'],
  });
  const chain = addChain(repo);
  const service = makeTouch(repo);

  const rejected = service.curiosityTouch(req({
    attemptId: 'a-injected',
    recordId: 'rec_injected',
    injectedRecordIds: [before.id],
  }));
  assert.equal(rejected.ok, true);
  assert.equal(rejected.applied, false);
  assert.equal(rejected.code, 'INJECTED_THIS_TURN');
  assert.deepEqual(repo.getRecord(before.id), before);
  assert.equal(repo.findTouches({ recordId: before.id }).length, 0);
  assert.equal(
    repo.findAudits({ action: TOUCH_SERVICE_AUDIT.REJECTED }).length,
    1,
  );

  // explore is only blocked by missing inquiry/evidence context, not by the
  // injected list
  const explored = service.curiosityTouch(req({
    attemptId: 'a-injected-explore',
    recordId: 'rec_injected',
    via: 'explore',
    sourceRef: 'read:1',
    evidenceId: chain.evidenceId,
    evidenceIds: [chain.evidenceId],
    injectedRecordIds: [before.id],
  }));
  assert.equal(explored.ok, true);
  assert.equal(explored.applied, true);
  assert.equal(explored.attestation, 'instrumented');
});

test('success=false stores a failed touch + audit, changes no time/count/state; validation rejections do not touch', (t) => {
  const { repo } = makeRepo(t);
  const before = addRecord(repo, 'rec_false', {
    curiosityState: 'cooling',
    lastTouchedAt: OLD,
    touchCount: 2,
    touchKinds: ['explore', 'self_recall'],
  });
  const service = makeTouch(repo);

  const failed = service.curiosityTouch(req({
    attemptId: 'a-false',
    recordId: 'rec_false',
    success: false,
    sourceRef: 'turn-touched-but-not-used',
  }));
  assert.equal(failed.ok, true);
  assert.equal(failed.applied, false);
  assert.equal(failed.code, 'TOUCH_NOT_SUCCESSFUL');
  assert.equal(failed.attestation, 'self_report');
  assert.deepEqual(repo.getRecord('rec_false'), before);
  const failedTouches = repo.findTouches({ recordId: 'rec_false' });
  assert.equal(failedTouches.length, 1);
  assert.equal(failedTouches[0].success, false);
  assert.equal(failedTouches[0].attestation, 'self_report');
  assert.equal(failedTouches[0].at, T0);
  assert.equal(failedTouches[0].sourceRef, 'turn-touched-but-not-used');
  assert.equal(repo.findAudits({ action: TOUCH_SERVICE_AUDIT.REJECTED }).length, 1);

  const beforeRejections = structuredClone(repo.getRecord('rec_false'));
  const noSource = service.curiosityTouch(req({
    attemptId: 'a-nosource',
    recordId: 'rec_false',
    sourceRef: undefined,
  }));
  assert.equal(noSource.applied, false);
  assert.equal(noSource.code, 'SOURCE_REF_REQUIRED');
  assert.deepEqual(repo.getRecord('rec_false'), beforeRejections);

  const badVia = service.curiosityTouch(req({
    attemptId: 'a-badvia',
    recordId: 'rec_false',
    via: 'reencounter',
  }));
  assert.equal(badVia.applied, false);
  assert.equal(badVia.code, 'INVALID_TOUCH_VIA');

  const at = service.curiosityTouch(req({ attemptId: 'a-at', recordId: 'rec_false', at: T0 }));
  assert.equal(at.ok, false);
  assert.equal(at.code, 'AT_NOT_ACCEPTED');
  assert.deepEqual(repo.getRecord('rec_false'), beforeRejections);

  // record-state / entry gates
  addRecord(repo, 'rec_disputed', { state: 'disputed' });
  const disputed = service.curiosityTouch(req({ attemptId: 'a-disputed', recordId: 'rec_disputed' }));
  assert.equal(disputed.applied, false);
  assert.equal(disputed.code, 'RECORD_NOT_TOUCHABLE');

  addRecord(repo, 'rec_anchor', {
    entry: 'anchor',
    anchorKind: 'preference',
    anchorSourceRef: 'owner:1',
    ownerConfirmed: true,
    reviewAt: '2027-03-01T00:00:00.000Z',
  });
  const anchor = service.curiosityTouch(req({ attemptId: 'a-anchor', recordId: 'rec_anchor' }));
  assert.equal(anchor.applied, false);
  assert.equal(anchor.code, 'NOT_CURIOSITY');
});

test('attemptId-derived opKey: exact replay applies once, changed payload is STALE, new attempt applies again; owner is not caller-forgeable', (t) => {
  const { repo } = makeRepo(t);
  addRecord(repo, 'rec_replay', { curiosityState: 'dormant', lastTouchedAt: OLD, touchCount: 0 });
  const service = makeTouch(repo);

  const request = req({ attemptId: 'attempt-replay-1', recordId: 'rec_replay', sourceRef: 'turn-replay' });
  const first = service.curiosityTouch({ ...request, ownerId: 'forged-owner' });
  assert.equal(first.applied, true);
  assert.equal(first.touchCount, 1);
  assert.equal(first.replayed, false);

  const touch = repo.findTouches({ recordId: 'rec_replay' })[0];
  assert.equal(
    touch.opKey,
    buildTouchAttemptOpKey({ ownerId: OWNER_ID, sessionId: SESSION, attemptId: 'attempt-replay-1' }),
  );

  const replay = service.curiosityTouch(request);
  assert.equal(replay.ok, true);
  assert.equal(replay.applied, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.touchId, first.touchId);
  assert.equal(replay.touchCount, 1);
  assert.equal(repo.findTouches({ recordId: 'rec_replay' }).length, 1);
  assert.equal(repo.getRecord('rec_replay').touchCount, 1);
  assert.equal(repo.findAudits({ action: TOUCH_SERVICE_AUDIT.APPLIED }).length, 1);

  const stale = service.curiosityTouch({ ...request, sourceRef: 'different' });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'STALE');
  assert.equal(repo.getRecord('rec_replay').touchCount, 1);
  assert.equal(repo.findTouches({ recordId: 'rec_replay' }).length, 1);

  const second = service.curiosityTouch({ ...request, attemptId: 'attempt-replay-2' });
  assert.equal(second.applied, true);
  assert.equal(second.replayed, false);
  assert.equal(repo.getRecord('rec_replay').touchCount, 2);
  assert.equal(repo.findTouches({ recordId: 'rec_replay' }).length, 2);

  // An explicitly supplied design-shaped opKey still works.
  const byOpKey = service.curiosityTouch({
    opKey: 'explicit-op-1',
    recordId: 'rec_replay',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-opkey',
  });
  assert.equal(byOpKey.applied, true);
  assert.equal(repo.getRecord('rec_replay').touchCount, 3);
});

test('associationId only strengthens an existing edge for a successful self_recall; never creates an edge', (t) => {
  const { repo } = makeRepo(t);
  addRecord(repo, 'rec_edge_a');
  addRecord(repo, 'rec_edge_b');
  repo.insertAssociationEdge({
    id: 'edge_1',
    fromRecordId: 'rec_edge_a',
    toRecordId: 'rec_edge_b',
    relation: 'thematic',
    why: '她自己的原话',
    strength: 0.5,
    coActivationCount: 0,
    lastActivatedAt: null,
    createdAt: T0,
    updatedAt: T0,
  });
  const chain = addChain(repo);
  addRecord(repo, 'rec_edge_explore', { curiosityState: 'cooling', lastTouchedAt: OLD });
  const service = makeTouch(repo);

  const applied = service.curiosityTouch(req({
    attemptId: 'a-edge-1',
    recordId: 'rec_edge_a',
    associationId: 'edge_1',
  }));
  assert.equal(applied.applied, true);
  assert.equal(applied.associationId, 'edge_1');
  assert.equal(applied.associationApplied, true);
  let edge = repo.getAssociationEdge('edge_1');
  assert.equal(edge.coActivationCount, 1);
  assert.equal(edge.lastActivatedAt, T0);
  assert.equal(edge.strength, strengthenedAssociationStrength(0.5));
  assert.ok(edge.strength > 0.5 && edge.strength <= 1);
  assert.equal(repo.findAssociationEdges({}).length, 1);
  assert.equal(repo.findAudits({ action: TOUCH_SERVICE_AUDIT.ASSOCIATION_STRENGTHENED }).length, 1);

  const again = service.curiosityTouch(req({
    attemptId: 'a-edge-2',
    recordId: 'rec_edge_a',
    associationId: 'edge_1',
  }));
  assert.equal(again.applied, true);
  edge = repo.getAssociationEdge('edge_1');
  assert.equal(edge.coActivationCount, 2);
  assert.ok(edge.strength > strengthenedAssociationStrength(0.5));

  // explore with an associationId never strengthens (only successful self_recall)
  const beforeExplore = structuredClone(repo.getAssociationEdge('edge_1'));
  const explored = service.curiosityTouch(req({
    attemptId: 'a-edge-explore',
    recordId: 'rec_edge_explore',
    via: 'explore',
    sourceRef: 'read:edge',
    evidenceId: chain.evidenceId,
    evidenceIds: [chain.evidenceId],
    associationId: 'edge_1',
  }));
  assert.equal(explored.applied, true);
  assert.deepEqual(repo.getAssociationEdge('edge_1'), beforeExplore);

  // missing associationId: the touch applies but no edge is created
  const missing = service.curiosityTouch(req({
    attemptId: 'a-edge-missing',
    recordId: 'rec_edge_b',
    associationId: 'edge_does_not_exist',
  }));
  assert.equal(missing.applied, true);
  assert.equal(missing.associationApplied, false);
  assert.equal(repo.findAssociationEdges({}).length, 1);
});

test('invalid input is rejected without writing: unknown record; missing op key identity', (t) => {
  const { repo } = makeRepo(t);
  const service = makeTouch(repo);
  const missingRecord = service.curiosityTouch(req({ attemptId: 'a-missing-rec', recordId: 'no_such_record' }));
  assert.equal(missingRecord.ok, false);
  assert.equal(missingRecord.code, 'INVALID');
  assert.equal(repo.findTouches({}).length, 0);

  const noAttempt = service.curiosityTouch({
    sessionId: SESSION,
    recordId: 'x',
    via: 'self_recall',
    success: true,
    sourceRef: 's',
  });
  assert.equal(noAttempt.ok, false);
  assert.equal(noAttempt.code, 'INVALID');

  assert.throws(
    () => createTouchService({ store: {}, now: () => T0 }),
    (error) => error.code === 'INVALID',
  );
});

// ---------------------------------------------------------------------------
// provider handle integration
// ---------------------------------------------------------------------------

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
    contextForStep: (payload) => ({
      channelId: OWNER_DESK,
      projection: payload?.projection ?? null,
    }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
  return { descriptor, flags };
}

function makeWiring(t) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => T0 });
  t.after(() => repo.close());
  const provider = createAssociativeMemoryProvider({ repository: repo, now: () => T0 });
  t.after(() => provider.close());
  const { descriptor, flags } = makeDescriptor();
  const handle = provider.registerConsumer(descriptor);
  const bound = handle.bindSession(SESSION, { channelId: OWNER_DESK });
  assert.equal(bound.ok, true);
  return { repo, provider, handle, descriptor, flags, provider };
}

const scope = { sessionId: SESSION, context: { channelId: OWNER_DESK } };

test('provider handle: attemptId touch through internal.curiosity_touch and assocmem_touch / tools; gate denials', async (t) => {
  const { repo, handle, flags, provider } = makeWiring(t);
  addRecord(repo, 'rec_handle', { curiosityState: 'cooling', lastTouchedAt: OLD, touchCount: 1 });
  const before = structuredClone(repo.getRecord('rec_handle'));

  assert.equal(handle.internal.curiosity_touch, handle.internal.curiosityTouch);
  assert.equal(handle.internal.assocmem_touch, handle.internal.curiosity_touch);
  assert.equal(handle.internal.tools.assocmem_touch, handle.internal.curiosity_touch);
  assert.ok(provider.manifest.tools.includes('assocmem_touch'));

  const first = handle.internal.curiosity_touch({
    ...scope,
    recordId: 'rec_handle',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-handle-1',
    attemptId: 'h-attempt-1',
    ownerId: 'forged-owner',
  });
  assert.equal(first.ok, true);
  assert.equal(first.applied, true);
  assert.equal(first.attestation, 'self_report');
  assert.equal(first.curiosityState, 'fresh');
  assert.equal(first.touchCount, 2);

  const touch = repo.findTouches({ recordId: 'rec_handle' })[0];
  assert.equal(touch.opKey, buildTouchAttemptOpKey({
    ownerId: 'wired-owner-id',
    sessionId: SESSION,
    attemptId: 'h-attempt-1',
  }));

  const replay = handle.internal.curiosity_touch({
    ...scope,
    recordId: 'rec_handle',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-handle-1',
    attemptId: 'h-attempt-1',
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.touchCount, 2);
  assert.equal(repo.findTouches({ recordId: 'rec_handle' }).length, 1);

  const viaAlias = handle.internal.assocmem_touch({
    ...scope,
    recordId: 'rec_handle',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-handle-2',
    attemptId: 'h-attempt-2',
  });
  assert.equal(viaAlias.applied, true);
  assert.equal(repo.getRecord('rec_handle').touchCount, 3);

  const deniedState = structuredClone(repo.getRecord('rec_handle'));
  const group = handle.internal.curiosity_touch({
    sessionId: SESSION,
    context: { channelId: 'group:g1' },
    recordId: 'rec_handle',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-denied',
    attemptId: 'h-attempt-3',
  });
  assert.equal(group.ok, false);
  assert.equal(group.code, 'NOT_OWNER');

  const unknown = handle.internal.curiosity_touch({
    sessionId: 'not-a-session',
    context: { channelId: OWNER_DESK },
    recordId: 'rec_handle',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-denied',
    attemptId: 'h-attempt-4',
  });
  assert.equal(unknown.code, 'NOT_OWNER');

  flags.enabled = false;
  const disabled = handle.internal.curiosity_touch({
    ...scope,
    recordId: 'rec_handle',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-disabled',
    attemptId: 'h-attempt-5',
  });
  assert.equal(disabled.code, 'NOT_OWNER');
  flags.enabled = true;

  flags.paused = true;
  const paused = handle.internal.curiosity_touch({
    ...scope,
    recordId: 'rec_handle',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-paused',
    attemptId: 'h-attempt-6',
  });
  assert.equal(paused.code, 'NOT_OWNER');
  flags.paused = false;

  repo.setMeta('control.global_paused', '1');
  const globalPaused = handle.internal.curiosity_touch({
    ...scope,
    recordId: 'rec_handle',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-global-paused',
    attemptId: 'h-attempt-7',
  });
  assert.equal(globalPaused.code, 'NOT_OWNER');
  repo.setMeta('control.global_paused', '0');

  assert.deepEqual(repo.getRecord('rec_handle'), deniedState);
  assert.equal(repo.getRecord('rec_handle').touchCount, 3);

  handle.releaseSession(SESSION);
  const released = handle.internal.curiosity_touch({
    ...scope,
    recordId: 'rec_handle',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-released',
    attemptId: 'h-attempt-8',
  });
  assert.equal(released.code, 'NOT_OWNER');

  assert.equal(before.touchCount, 1);
  handle.dispose();
  const disposed = handle.internal.curiosity_touch({
    ...scope,
    recordId: 'rec_handle',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-disposed',
    attemptId: 'h-attempt-9',
  });
  assert.equal(disposed.ok, false);
  assert.equal(disposed.code, 'NOT_OWNER');
  assert.equal(repo.getRecord('rec_handle').touchCount, 3);
});

test('provider handle: projection shownRecordIds block self_recall; new turn allows; turn context gates explore', async (t) => {
  const { repo, handle } = makeWiring(t);
  addRecord(repo, 'rec_projected', { curiosityState: 'cooling', lastTouchedAt: OLD, touchCount: 0 });
  const before = structuredClone(repo.getRecord('rec_projected'));

  const projected = await handle.internal.projectForStep({
    ...scope,
    query: '渡鸦',
    turnId: 'turn-show-1',
    projection: { turnId: 'turn-show-1', sections: [], context: [] },
  });
  assert.equal(projected.ok, true);
  assert.ok(projected.clues.some((clue) => clue.id === 'rec_projected'));

  const rejected = handle.internal.curiosity_touch({
    ...scope,
    recordId: 'rec_projected',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-show-1',
    attemptId: 'h-show-rejected',
    turnId: 'turn-show-1',
  });
  assert.equal(rejected.ok, true);
  assert.equal(rejected.applied, false);
  assert.equal(rejected.code, 'INJECTED_THIS_TURN');
  assert.deepEqual(repo.getRecord('rec_projected'), before);
  assert.equal(repo.findTouches({ recordId: 'rec_projected' }).length, 0);

  // A caller-supplied different turnId must NOT clear the provider-owned
  // shown list (latest projected turn wins).
  const forgedTurn = handle.internal.curiosity_touch({
    ...scope,
    recordId: 'rec_projected',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-show-1',
    attemptId: 'h-show-forged-turn',
    turnId: 'made-up-turn',
  });
  assert.equal(forgedTurn.applied, false);
  assert.equal(forgedTurn.code, 'INJECTED_THIS_TURN');

  // A new projected turn with no hit resets the turn state: self_recall applies.
  const nextProjected = await handle.internal.projectForStep({
    ...scope,
    query: '鲸鱼',
    turnId: 'turn-show-2',
    projection: { turnId: 'turn-show-2', sections: [], context: [] },
  });
  assert.equal(nextProjected.ok, true);
  assert.equal(nextProjected.clues.length, 0);
  const nextTurn = handle.internal.curiosity_touch({
    ...scope,
    recordId: 'rec_projected',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-next',
    attemptId: 'h-show-next',
    turnId: 'turn-show-2',
  });
  assert.equal(nextTurn.applied, true);
  assert.equal(nextTurn.attestation, 'self_report');
  assert.equal(repo.getRecord('rec_projected').touchCount, 1);

  // explore without registered turn context is rejected
  const chain = addChain(repo);
  addRecord(repo, 'rec_explore_handle', { curiosityState: 'cooling', lastTouchedAt: OLD });
  const noContext = handle.internal.curiosity_touch({
    ...scope,
    recordId: 'rec_explore_handle',
    via: 'explore',
    success: true,
    sourceRef: 'read:ctx',
    inquiryId: chain.inquiryId,
    attemptId: 'h-explore-noctx',
    turnId: 'turn-explore-1',
  });
  assert.equal(noContext.applied, false);
  assert.equal(noContext.code, 'INQUIRY_NOT_IN_CONTEXT');

  // Only a real projection can make another turn authoritative; noteTurnContext
  // may only add inquiry/evidence context for a turn (never switch shown state).
  const exploreProjected = await handle.internal.projectForStep({
    ...scope,
    query: '渡鸦',
    turnId: 'turn-explore-1',
    projection: { turnId: 'turn-explore-1', sections: [], context: [] },
  });
  assert.equal(exploreProjected.ok, true);
  assert.ok(exploreProjected.shownRecordIds.includes('rec_explore_handle'));

  const noted = handle.internal.noteTurnContext({
    ...scope,
    turnId: 'turn-explore-1',
    inquiryIds: [chain.inquiryId],
  });
  assert.equal(noted.ok, true);
  assert.deepEqual(noted.inquiryIds, [chain.inquiryId]);
  assert.deepEqual(handle.internal.getTurnContext({ ...scope, turnId: 'turn-explore-1' }).inquiryIds, [chain.inquiryId]);

  const allowed = handle.internal.curiosity_touch({
    ...scope,
    recordId: 'rec_explore_handle',
    via: 'explore',
    success: true,
    sourceRef: 'read:ctx',
    inquiryId: chain.inquiryId,
    attemptId: 'h-explore-ctx',
    turnId: 'turn-explore-1',
  });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.applied, true);
  assert.equal(allowed.attestation, 'instrumented');
  assert.equal(repo.findTouches({ recordId: 'rec_explore_handle' })[0].inquiryId, chain.inquiryId);
});

test('acceptance: 50 real handle.internal.projectForStep calls change no touch fields; the shown record then blocks self_recall', async (t) => {
  const { repo, handle } = makeWiring(t);
  addRecord(repo, 'rec_fifty_touch', { curiosityState: 'fresh', lastTouchedAt: OLD, touchCount: 0 });
  addRecord(repo, 'rec_fifty_other', { curiosityState: 'cooling', lastTouchedAt: OLD, touchCount: 2 });

  const before = structuredClone(repo.findRecords({}));
  const touchesBefore = repo.findTouches({}).length;
  const auditsBefore = repo.findAudits({}).length;
  const metaBefore = repo.listMeta();

  for (let index = 0; index < 50; index += 1) {
    const turnId = `turn-fifty-touch-${index}`;
    const out = await handle.internal.projectForStep({
      ...scope,
      query: '渡鸦',
      turnId,
      projection: { turnId, sections: [], context: [] },
    });
    assert.equal(out.ok, true);
    assert.ok(out.clues.length >= 1);
    assert.ok(out.shownRecordIds.includes('rec_fifty_touch'));
  }

  assert.deepEqual(repo.findRecords({}), before);
  assert.equal(repo.findTouches({}).length, touchesBefore);
  assert.equal(repo.findAudits({}).length, auditsBefore);
  assert.deepEqual(repo.listMeta(), metaBefore);
  for (const old of before) {
    const now = repo.getRecord(old.id);
    assert.equal(now.lastTouchedAt, old.lastTouchedAt);
    assert.equal(now.touchCount, old.touchCount);
    assert.equal(now.curiosityState, old.curiosityState);
  }

  const blocked = handle.internal.curiosity_touch({
    ...scope,
    recordId: 'rec_fifty_touch',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-fifty-touch-49',
    attemptId: 'h-fifty-blocked',
    turnId: 'turn-fifty-touch-49',
  });
  assert.equal(blocked.applied, false);
  assert.equal(blocked.code, 'INJECTED_THIS_TURN');
  assert.equal(repo.getRecord('rec_fifty_touch').touchCount, 0);
  assert.equal(repo.getRecord('rec_fifty_touch').lastTouchedAt, OLD);
});

// ---------------------------------------------------------------------------
// Round-5 review regressions: authoritative turn ownership
// ---------------------------------------------------------------------------

test('regression: forged turnId / noteTurnContext for another turn cannot clear shownRecordIds; new attemptId cannot bypass', async (t) => {
  const { repo, handle } = makeWiring(t);
  addRecord(repo, 'rec_guard', { curiosityState: 'cooling', lastTouchedAt: OLD, touchCount: 0 });

  const first = await handle.internal.projectForStep({
    ...scope,
    query: '渡鸦',
    turnId: 'auth-turn-1',
    projection: { turnId: 'auth-turn-1', sections: [], context: [] },
  });
  assert.equal(first.ok, true);
  assert.ok(first.shownRecordIds.includes('rec_guard'));
  assert.equal(handle.__debug().projection.turns.length, 1);

  // A caller-supplied turnId without an authoritative projection.turnId is
  // ignored: it must not become the turn state nor clear the shown list.
  const forged = await handle.internal.projectForStep({
    ...scope,
    query: '渡鸦',
    turnId: 'forged-turn',
  });
  assert.equal(forged.ok, true);
  assert.equal(forged.turnId, null, 'payload.turnId alone is not an authoritative turn');
  assert.ok(forged.shownRecordIds.includes('rec_guard'));
  assert.equal(handle.__debug().projection.turns.length, 1);
  assert.equal(handle.__debug().projection.turns[0].turnId, 'auth-turn-1');

  const byForgedTurn = handle.internal.curiosity_touch({
    ...scope,
    recordId: 'rec_guard',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-forged',
    attemptId: 'h-forged-turn-1',
    turnId: 'forged-turn',
  });
  assert.equal(byForgedTurn.applied, false);
  assert.equal(byForgedTurn.code, 'INJECTED_THIS_TURN');

  // A forged turnId inside context.projection is equally untrusted.
  const byForgedContext = handle.internal.curiosity_touch({
    sessionId: SESSION,
    context: { channelId: OWNER_DESK, projection: { turnId: 'forged-context-turn' } },
    recordId: 'rec_guard',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-context-forged',
    attemptId: 'h-forged-context-turn',
  });
  assert.equal(byForgedContext.applied, false);
  assert.equal(byForgedContext.code, 'INJECTED_THIS_TURN');

  // noteTurnContext only stores inquiry/evidence context for the given turn;
  // it never switches/replaces the authoritative turn state (R5-F2).
  const noted = handle.internal.noteTurnContext({
    ...scope,
    turnId: 'another-turn',
    inquiryIds: ['inq_not_current'],
  });
  assert.equal(noted.ok, true);
  assert.deepEqual(noted.shownRecordIds, []);
  assert.equal(handle.__debug().projection.turns[0].turnId, 'auth-turn-1');
  assert.equal(handle.__debug().projection.turns[0].shownRecordIds.includes('rec_guard'), true);

  // A new attemptId must not wash the injection guard away either.
  const byNewAttempt = handle.internal.curiosity_touch({
    ...scope,
    recordId: 'rec_guard',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-auth-1',
    attemptId: 'h-forged-turn-new-attempt-2',
    turnId: 'auth-turn-1',
  });
  assert.equal(byNewAttempt.applied, false);
  assert.equal(byNewAttempt.code, 'INJECTED_THIS_TURN');
  assert.equal(repo.getRecord('rec_guard').touchCount, 0);
  assert.equal(repo.findTouches({}).length, 0);
});

test('regression: a projection without turnId still pins shownRecordIds for the self_recall guard (no named turn)', async (t) => {
  const { repo, handle } = makeWiring(t);
  addRecord(repo, 'rec_no_turn', { curiosityState: 'cooling', lastTouchedAt: OLD, touchCount: 0 });

  const projected = await handle.internal.projectForStep({ ...scope, query: '渡鸦' });
  assert.equal(projected.ok, true);
  assert.equal(projected.turnId, null);
  assert.ok(projected.clues.some((clue) => clue.id === 'rec_no_turn'));
  assert.ok(projected.shownRecordIds.includes('rec_no_turn'));
  assert.ok(projected.text.length > 0);
  assert.deepEqual(handle.__debug().projection.turns, [], 'no named turn state is invented');

  for (const attemptId of ['h-no-turn-1', 'h-no-turn-2']) {
    const blocked = handle.internal.curiosity_touch({
      ...scope,
      recordId: 'rec_no_turn',
      via: 'self_recall',
      success: true,
      sourceRef: 'turn-no-turn',
      attemptId,
    });
    assert.equal(blocked.applied, false);
    assert.equal(blocked.code, 'INJECTED_THIS_TURN');
  }
  assert.equal(repo.getRecord('rec_no_turn').touchCount, 0);
  assert.equal(repo.findTouches({}).length, 0);
});

// ---------------------------------------------------------------------------
// Round-5 regressions: R5-F4 (bad FK), R5-F5 (cached INVALID), R5-F6 (edge)
// ---------------------------------------------------------------------------

test('R5-F4 regression: missing FK rows never become UNAVAILABLE or audit-less; a bogus optional questionId is dropped', (t) => {
  const { repo } = makeRepo(t);
  addRecord(repo, 'rec_fk_explore', { curiosityState: 'cooling', lastTouchedAt: OLD });
  addRecord(repo, 'rec_fk_question', { curiosityState: 'cooling', lastTouchedAt: OLD });
  addRecord(repo, 'rec_fk_false', { curiosityState: 'cooling', lastTouchedAt: OLD });
  const service = makeTouch(repo);

  const auditsBefore = repo.findAudits({}).length;
  const explore = service.curiosityTouch(req({
    attemptId: 'r5f4-explore',
    recordId: 'rec_fk_explore',
    via: 'explore',
    sourceRef: 'read:missing',
    inquiryId: 'inq_missing_r5',
    inquiryIds: ['inq_missing_r5'],
  }));
  assert.equal(explore.ok, true);
  assert.equal(explore.applied, false);
  assert.notEqual(explore.code, 'UNAVAILABLE');
  assert.ok(repo.findAudits({}).length > auditsBefore, 'rejected touch must leave an audit');
  assert.equal(repo.getRecord('rec_fk_explore').touchCount, 0);
  assert.equal(repo.getRecord('rec_fk_explore').curiosityState, 'cooling');
  assert.equal(repo.findTouches({ recordId: 'rec_fk_explore' }).length, 0);

  const bogusQuestion = service.curiosityTouch(req({
    attemptId: 'r5f4-question',
    recordId: 'rec_fk_question',
    questionId: 'q_missing_r5',
  }));
  assert.equal(bogusQuestion.ok, true);
  assert.equal(bogusQuestion.applied, true);
  assert.equal(repo.getRecord('rec_fk_question').touchCount, 1);
  assert.equal(repo.findTouches({ recordId: 'rec_fk_question' })[0].questionId, null);

  const touchesBeforeFalse = repo.findTouches({ recordId: 'rec_fk_false' }).length;
  const auditsBeforeFalse = repo.findAudits({}).length;
  const failed = service.curiosityTouch(req({
    attemptId: 'r5f4-false',
    recordId: 'rec_fk_false',
    success: false,
    inquiryId: 'inq_missing_r5',
    inquiryIds: ['inq_missing_r5'],
  }));
  assert.equal(failed.ok, true);
  assert.equal(failed.code, 'TOUCH_NOT_SUCCESSFUL');
  assert.equal(repo.findTouches({ recordId: 'rec_fk_false' }).length, touchesBeforeFalse + 1);
  assert.ok(repo.findAudits({}).length > auditsBeforeFalse);
});

test('R5-F5 regression: missing-record INVALID is rolled back so the same attemptId succeeds after the record exists', (t) => {
  const { repo } = makeRepo(t);
  const service = makeTouch(repo);
  const first = service.curiosityTouch(req({ attemptId: 'r5f5-retry', recordId: 'rec_later_r5' }));
  assert.equal(first.ok, false);
  assert.equal(first.code, 'INVALID');
  assert.equal(
    repo.getIdempotency(buildTouchAttemptOpKey({ ownerId: OWNER_ID, sessionId: SESSION, attemptId: 'r5f5-retry' })),
    null,
    'the failed attempt must not leave a cached receipt',
  );

  addRecord(repo, 'rec_later_r5');
  const retry = service.curiosityTouch(req({ attemptId: 'r5f5-retry', recordId: 'rec_later_r5' }));
  assert.equal(retry.ok, true);
  assert.equal(retry.applied, true);
  assert.equal(repo.getRecord('rec_later_r5').touchCount, 1);
});

test('R5-F6 regression: an associationId whose edge does not contain the touched record is not strengthened', (t) => {
  const { repo } = makeRepo(t);
  addRecord(repo, 'rec_r5f6_a');
  addRecord(repo, 'rec_r5f6_b');
  addRecord(repo, 'rec_r5f6_c');
  repo.insertAssociationEdge({
    id: 'edge_r5f6_unrelated',
    fromRecordId: 'rec_r5f6_b',
    toRecordId: 'rec_r5f6_c',
    relation: 'thematic',
    why: '与 rec_r5f6_a 无关的边',
    strength: 0.5,
    coActivationCount: 0,
    lastActivatedAt: null,
    createdAt: T0,
    updatedAt: T0,
  });
  const service = makeTouch(repo);
  const unrelated = service.curiosityTouch(req({
    attemptId: 'r5f6-unrelated',
    recordId: 'rec_r5f6_a',
    associationId: 'edge_r5f6_unrelated',
  }));
  assert.equal(unrelated.applied, true);
  assert.equal(unrelated.associationApplied, false);
  const edge = repo.getAssociationEdge('edge_r5f6_unrelated');
  assert.equal(edge.coActivationCount, 0);
  assert.equal(edge.strength, 0.5);
  assert.equal(edge.lastActivatedAt, null);
  assert.equal(repo.findAudits({ action: TOUCH_SERVICE_AUDIT.ASSOCIATION_STRENGTHENED }).length, 0);

  repo.insertAssociationEdge({
    id: 'edge_r5f6_related',
    fromRecordId: 'rec_r5f6_a',
    toRecordId: 'rec_r5f6_b',
    relation: 'entity',
    why: '这条边含被 touch 的 record',
    strength: 0.5,
    coActivationCount: 0,
    lastActivatedAt: null,
    createdAt: T0,
    updatedAt: T0,
  });
  const related = service.curiosityTouch(req({
    attemptId: 'r5f6-related',
    recordId: 'rec_r5f6_a',
    associationId: 'edge_r5f6_related',
  }));
  assert.equal(related.applied, true);
  assert.equal(related.associationApplied, true);
  assert.equal(repo.getAssociationEdge('edge_r5f6_related').coActivationCount, 1);
});

test('regression: the first named turn after a turnId-less projection clears the loose shown guard (current shown still blocked)', async (t) => {
  const { repo, handle } = makeWiring(t);
  addRecord(repo, 'rec_loose_old', { curiosityState: 'cooling', lastTouchedAt: OLD, touchCount: 0 });
  addRecord(repo, 'rec_loose_new', {
    curiosityState: 'cooling',
    lastTouchedAt: OLD,
    touchCount: 0,
    gist: '鲸鱼会唱歌吗',
    herWords: '鲸鱼的歌',
  });

  const loose = await handle.internal.projectForStep({ ...scope, query: '渡鸦' });
  assert.equal(loose.turnId, null);
  assert.ok(loose.shownRecordIds.includes('rec_loose_old'));
  assert.deepEqual(handle.__debug().projection.turns, []);

  const named = await handle.internal.projectForStep({
    ...scope,
    query: '鲸鱼',
    turnId: 'turn-after-loose-1',
    projection: { turnId: 'turn-after-loose-1', sections: [], context: [] },
  });
  assert.equal(named.ok, true);
  assert.equal(named.turnId, 'turn-after-loose-1');
  assert.ok(named.shownRecordIds.includes('rec_loose_new'));
  assert.equal(named.shownRecordIds.includes('rec_loose_old'), false);
  assert.equal(handle.__debug().projection.looseStates.length, 0);

  // This turn's real shown record is still protected.
  const blockedNew = handle.internal.curiosity_touch({
    ...scope,
    recordId: 'rec_loose_new',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-after-loose-1',
    attemptId: 'h-loose-blocked-new',
    turnId: 'turn-after-loose-1',
  });
  assert.equal(blockedNew.applied, false);
  assert.equal(blockedNew.code, 'INJECTED_THIS_TURN');

  // The old turnId-less shown list no longer blocks self_recall.
  const allowedOld = handle.internal.curiosity_touch({
    ...scope,
    recordId: 'rec_loose_old',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-after-loose-1',
    attemptId: 'h-loose-allowed-old',
    turnId: 'turn-after-loose-1',
  });
  assert.equal(allowedOld.ok, true);
  assert.equal(allowedOld.applied, true);
  assert.equal(repo.getRecord('rec_loose_old').touchCount, 1);

  // The named turn's shown record stays blocked for later attempts too.
  const blockedNewAgain = handle.internal.curiosity_touch({
    ...scope,
    recordId: 'rec_loose_new',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-after-loose-1',
    attemptId: 'h-loose-blocked-new-2',
    turnId: 'turn-after-loose-1',
  });
  assert.equal(blockedNewAgain.applied, false);
  assert.equal(blockedNewAgain.code, 'INJECTED_THIS_TURN');
  assert.equal(repo.getRecord('rec_loose_new').touchCount, 0);
});
