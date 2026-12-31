/**
 * Round 8 bug hunt — new G1/G3 provider wiring (maintenance scheduler +
 * afterInquirySuccess). Real in-memory Repository, real
 * createAssociativeMemoryProvider, fixed injected clock, no file writes.
 *
 * Every assertion encodes the behaviour the new wiring promises; the two
 * tests below fail on the current code (see design/bug-hunt-m15-round8.md).
 *
 * R8-1  an explicit maintenance `now` in the future is written into the
 *       persisted lazy/sweep watermarks, so a later (normally due) automatic
 *       owner:desk round is treated as "not-due" until the next low-peak UTC
 *       day gives the sweep a chance to self-heal.
 * R8-2  (additional evidence for m15-gap-review B4) a replayed successful
 *       begin_inquiry re-runs afterInquirySuccess: besides adding the old
 *       inquiryId to the new turn's context it also flips that new turn's
 *       `followed` association candidate to `searched`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { newCuriosityRecord } from '../src/core/lifecycle.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { MAINTENANCE_META } from '../src/provider/maintenance-scheduler.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';

const T0 = '2027-06-01T12:00:00.000Z'; // midday UTC: lazy only, no sweep window
const OWNER_DESK = 'owner:desk';
const SESSION = 'desk-round8';
const scope = (extra = {}) => ({ sessionId: SESSION, context: { channelId: OWNER_DESK }, ...extra });

const INERT_RECALL = Object.freeze({
  recall: () => ({ ok: true, hits: [], gaps: [], files: [], errors: [], questions: [] }),
  read: () => null,
});

let seq = 0;

function makeDescriptor() {
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:bug-hunt-round8',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'bug-hunt-round8-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => true,
    isPaused: () => false,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => id === SESSION,
    sessions: () => [{ id: SESSION, channelId: OWNER_DESK, context: { channelId: OWNER_DESK } }],
    requestConnection: () => ({ ok: true, pending: true, requestId: 'round8-request' }),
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

function makeWorld(t, options = {}) {
  const clock = { now: options.start ?? T0 };
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => clock.now });
  t.after(() => repo.close());
  const newId = (prefix) => `${prefix}_round8_${++seq}`;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => clock.now,
    newId,
    ...(options.providerOptions ?? {}),
  });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(makeDescriptor());
  assert.equal(handle.bindSession(SESSION, { channelId: OWNER_DESK }).ok, true);
  return { db, repo, clock, provider, handle };
}

function addCuriosity(repo, id, overrides = {}) {
  const record = newCuriosityRecord({
    id,
    now: T0,
    gist: `渡鸦能记住人脸 ${id}`,
    herWords: `渡鸦的原话 ${id}`,
    ...overrides,
  });
  delete record.evidenceIds;
  return repo.insertRecord(record);
}

function addEdge(repo, id, fromRecordId, toRecordId) {
  return repo.insertAssociationEdge({
    id,
    fromRecordId,
    toRecordId,
    relation: 'thematic',
    why: '它们都在讲动物怎么认路',
    strength: 0.6,
    coActivationCount: 0,
    lastActivatedAt: null,
    createdAt: T0,
    updatedAt: T0,
  });
}

function seedQuestion(repo) {
  const n = ++seq;
  const interestId = `interest_round8_${n}`;
  const questionId = `question_round8_${n}`;
  repo.insertInterest({
    id: interestId,
    herWords: `渡鸦的记忆问题 ${n}？`,
    whyInteresting: '想知道答案',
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
    text: `渡鸦能记多久 ${n}？`,
    herWords: `渡鸦的记忆问题 ${n}？`,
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
  return { interestId, questionId };
}

// ---------------------------------------------------------------------------
// R8-1 — caller-controlled future `now` poisons the persisted watermark
// ---------------------------------------------------------------------------

test('R8-1: explicit maintenance with a future now does NOT poison the persisted watermarks; the next normally-due owner:desk recall still runs', async (t) => {
  const w = makeWorld(t);
  addCuriosity(w.repo, 'rec_r8_poison_1', { lastTouchedAt: '2027-05-01T00:00:00.000Z' });

  const future = '2099-01-01T03:00:00.000Z'; // future AND inside the low-peak UTC window
  const out = w.handle.internal.maintenance.runDue({ ...scope(), now: future });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.ran, true);
  // Round-8 fix: the SCAN uses the caller-supplied now, but the persisted
  // watermark always uses the provider-owned clock (T0), never the future now.
  assert.equal(w.repo.getMeta(MAINTENANCE_META.LAZY_AT), T0);
  assert.equal(w.repo.getMeta(MAINTENANCE_META.SWEEP_DAY), '2027-06-01');
  assert.notEqual(w.repo.getMeta(MAINTENANCE_META.LAZY_AT), future);

  // Real time is still 2027 and >1h has passed since T0: a fresh old record
  // should make this ordinary owner:desk recall a due lazy round.
  w.clock.now = '2027-06-01T14:00:00.000Z';
  addCuriosity(w.repo, 'rec_r8_poison_2', { lastTouchedAt: '2027-05-01T00:00:00.000Z' });

  const recalled = await w.handle.recall({ ...scope(), query: '渡鸦', topK: 5 });
  assert.equal(recalled.ok, true, JSON.stringify(recalled));
  const auto = w.handle.__debug().maintenance.lastAuto;
  assert.equal(auto.ran, true, 'a due lazy round after >1h must still run');
  assert.equal(w.repo.getRecord('rec_r8_poison_2').curiosityState, 'dormant');
  assert.equal(w.repo.getMeta(MAINTENANCE_META.LAZY_AT), w.clock.now);
});

// ---------------------------------------------------------------------------
// R8-2 — replay of begin_inquiry also marks the NEW turn's followed candidate
//         searched (more evidence for m15-gap-review B4)
// ---------------------------------------------------------------------------

test('R8-2: replaying a previous turn\'s begin_inquiry must not mark the new turn\'s followed association candidate searched', async (t) => {
  const w = makeWorld(t, { providerOptions: { recallPort: INERT_RECALL } });
  addCuriosity(w.repo, 'rec_r8_raven', {
    gist: '渡鸦能记住人脸，实验记录持续数年',
  });
  addCuriosity(w.repo, 'rec_r8_bee', {
    gist: '蜜蜂用八字舞告诉同伴花蜜的方向',
    herWords: '蜜蜂怎么交流',
  });
  addEdge(w.repo, 'edge_r8_raven_bee', 'rec_r8_raven', 'rec_r8_bee');
  const q = seedQuestion(w.repo);

  let projected = await w.handle.internal.projectForStep({
    ...scope(),
    query: '渡鸦',
    mode: 'mixed',
    projection: { turnId: 'r8-turn-A', sections: [], context: [] },
  });
  assert.equal(projected.ok, true);
  const begun = w.handle.internal.begin_inquiry({
    ...scope(),
    opKey: 'r8-replay-begin',
    questionId: q.questionId,
    trigger: 'manual',
  });
  assert.equal(begun.ok, true, JSON.stringify(begun));

  projected = await w.handle.internal.projectForStep({
    ...scope(),
    query: '渡鸦',
    mode: 'mixed',
    projection: { turnId: 'r8-turn-B', sections: [], context: [] },
  });
  assert.equal(projected.ok, true);
  const assoc = w.handle.internal.associate({
    ...scope(),
    opKey: 'r8-replay-assoc',
    cue: '渡鸦',
    limit: 2,
  });
  assert.equal(assoc.ok, true, JSON.stringify(assoc));
  assert.equal(assoc.candidates.length, 1);
  const candidate = assoc.candidates[0];
  const followed = w.handle.internal.record_understanding({
    ...scope(),
    opKey: 'r8-replay-followed',
    candidateId: candidate.id,
    herWords: '它们都在讲动物怎么认路。',
    sourceIds: ['rec_r8_raven'],
    uncertainty: '只是联想。',
    claims: [],
    followed: true,
  });
  assert.equal(followed.ok, true, JSON.stringify(followed));
  assert.equal(followed.status, 'followed');

  // Turn B starts empty (the turn-A context belongs to the old turn).
  assert.deepEqual(w.handle.internal.getTurnContext({ ...scope(), turnId: 'r8-turn-B' }).inquiryIds, []);

  // Replay the turn-A begin_inquiry payload verbatim inside turn B.
  const replay = w.handle.internal.begin_inquiry({
    ...scope(),
    opKey: 'r8-replay-begin',
    questionId: q.questionId,
    trigger: 'manual',
  });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.inquiryId, begun.inquiryId);

  const stateAfter = w.handle.internal.association.state(scope());
  const after = stateAfter.candidates.find((item) => item.id === candidate.id);
  assert.equal(after.status, 'followed',
    'a replayed old begin_inquiry must not advance the new turn candidate to searched');
});
