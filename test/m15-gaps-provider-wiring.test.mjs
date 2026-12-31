/**
 * M15 gate G1 + G3 — provider/handle production wiring.
 *
 * G1: an owner:desk recall / write round lazily runs curiosity_decay, the
 *     Encounter TTL sweep and contradiction expireDue; the am_meta
 *     watermarks throttle it (rolling ~1h lazy, one low-peak UTC day sweep).
 *     No timer exists anywhere in src.
 * G3: begin_inquiry / record_evidence auto-populate the provider turn
 *     context (explore touch works without noteTurnContext); the agent-facing
 *     begin_inquiry entry cannot self-report trigger=manual around the daily
 *     automatic inquiry quota; association candidates reach the real
 *     Projection callback path and `followed -> searched` is driven by a
 *     successful begin_inquiry.
 *
 * Every DB here is a real Repository over an in-memory SQLite connection;
 * the provider under test is the real createAssociativeMemoryProvider / createHandle.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { POLICY_VERSION } from '../src/core/constants.mjs';
import { newCuriosityRecord } from '../src/core/lifecycle.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { MAINTENANCE_META } from '../src/provider/maintenance-scheduler.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';

const T0 = '2027-06-01T12:00:00.000Z'; // midday UTC: lazy only, no sweep window
const T_SWEEP = '2027-06-01T03:00:00.000Z'; // inside the default low-peak UTC window
const OWNER_DESK = 'owner:desk';
const SESSION = 'desk-gaps-1';
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const INERT_RECALL = Object.freeze({
  recall: () => ({ ok: true, hits: [], gaps: [], files: [], errors: [], questions: [] }),
  read: () => null,
});

let seq = 0;
const isoAt = (ms) => new Date(ms).toISOString();
const msOf = (iso) => Date.parse(iso);
const scope = (extra = {}) => ({ sessionId: SESSION, context: { channelId: OWNER_DESK }, ...extra });

function makeDescriptor(flags) {
  const ledger = [{ id: SESSION, channelId: OWNER_DESK, context: { channelId: OWNER_DESK } }];
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:m15-gaps-provider-wiring',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'm15-gaps-provider-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => flags.enabled,
    isPaused: () => flags.paused,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => id === SESSION,
    sessions: () => ledger.map((row) => ({ ...row })),
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r-gaps' }),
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
  const newId = (prefix) => `${prefix}_gapwire_${++seq}`;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => clock.now,
    newId,
    ...(options.providerOptions ?? {}),
  });
  t.after(() => provider.close());
  const flags = { enabled: true, paused: false };
  const handle = provider.registerConsumer(makeDescriptor(flags));
  const bound = handle.bindSession(SESSION, { channelId: OWNER_DESK });
  assert.equal(bound.ok, true, JSON.stringify(bound));
  return {
    db,
    repo,
    clock,
    flags,
    provider,
    handle,
    newId,
    op: (label = 'op') => `${label}-${++seq}`,
  };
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

function addAnchor(repo, id, overrides = {}) {
  return repo.insertRecord({
    id,
    kind: 'episodic',
    entry: 'anchor',
    domain: 'self',
    gist: `anchor gist ${id}`,
    herWords: null,
    anchorKind: 'commitment',
    anchorSourceRef: `anchor-source:${id}`,
    ownerConfirmed: true,
    reviewAt: '2027-08-01T00:00:00.000Z',
    confidence: 0.9,
    importance: 0.9,
    state: 'active',
    validFrom: T0,
    validTo: null,
    expiresAt: null,
    scope: OWNER_DESK,
    lastTouchedAt: T0,
    policyVersion: 'v1.1',
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  });
}

function addEdge(repo, id, fromRecordId, toRecordId, overrides = {}) {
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
    ...overrides,
  });
}

function seedQuestion(repo, overrides = {}) {
  const n = ++seq;
  const interestId = `interest_gapwire_${n}`;
  const questionId = `question_gapwire_${n}`;
  const herWords = overrides.herWords ?? `渡鸦的记忆问题 ${n}？`;
  repo.insertInterest({
    id: interestId,
    herWords,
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
    text: overrides.text ?? `渡鸦能记多久 ${n}？`,
    herWords,
    gap: { known: [], missing: '能记多久', guesses: [] },
    expectedInfoGain: null,
    learnability: null,
    cost: null,
    whyNow: '此刻想问',
    origin: 'conversation',
    originRef: null,
    state: overrides.state ?? 'open',
    askCount: 0,
    lastShownTurnId: null,
    nextReviewAt: null,
    createdAt: T0,
    updatedAt: T0,
  });
  return { interestId, questionId, herWords, text: overrides.text ?? `渡鸦能记多久 ${n}？` };
}

// ---------------------------------------------------------------------------
// G1 — automatic lazy maintenance on a normal owner:desk round
// ---------------------------------------------------------------------------

test('G1 auto lazy: an owner:desk recall triggers due decay exactly once, then the am_meta watermark throttles it until the next hour', async (t) => {
  const w = makeWorld(t);
  addCuriosity(w.repo, 'rec_g1_local_old', { lastTouchedAt: '2027-05-01T00:00:00.000Z' });
  const auditsBefore = w.repo.findAudits({}).length;

  const first = await w.handle.recall({ ...scope(), query: '渡鸦', topK: 5 });
  assert.equal(first.ok, true);
  // Due decay happened without any explicit runDecay/runMaintenance call.
  assert.equal(w.repo.getRecord('rec_g1_local_old').curiosityState, 'dormant');
  assert.equal(w.repo.getMeta(MAINTENANCE_META.LAZY_AT), T0);
  assert.equal(w.repo.getMeta(MAINTENANCE_META.SWEEP_DAY), null, 'midday UTC is not low-peak');
  assert.equal(w.repo.findAudits({}).length, auditsBefore + 1, 'one decay transition, one audit');
  const auto1 = w.handle.__debug().maintenance.lastAuto;
  assert.equal(auto1.ok, true);
  assert.equal(auto1.ran, true);
  assert.equal(auto1.reason, 'lazy');
  assert.equal(auto1.due.lazy, true);
  assert.equal(auto1.due.sweep, false);
  assert.deepEqual(auto1.dormant, ['rec_g1_local_old']);

  // A second old record exists, but the same-hour watermark blocks a rescan.
  addCuriosity(w.repo, 'rec_g1_local_old2', { lastTouchedAt: '2027-05-01T00:00:00.000Z' });
  const auditsAfterFirst = w.repo.findAudits({}).length;
  const second = await w.handle.recall({ ...scope(), query: '渡鸦', topK: 5 });
  assert.equal(second.ok, true, 'a not-due round still returns its normal recall result');
  assert.equal(w.repo.getRecord('rec_g1_local_old2').curiosityState, 'fresh');
  const auto2 = w.handle.__debug().maintenance.lastAuto;
  assert.equal(auto2.ran, false);
  assert.equal(auto2.reason, 'not-due');
  assert.equal(w.repo.getMeta(MAINTENANCE_META.LAZY_AT), T0);
  assert.equal(w.repo.findAudits({}).length, auditsAfterFirst);

  // The next hourly window makes it due again; the record missed last scan decays now.
  w.clock.now = isoAt(msOf(T0) + HOUR_MS);
  await w.handle.recall({ ...scope(), query: '渡鸦', topK: 5 });
  assert.equal(w.repo.getRecord('rec_g1_local_old2').curiosityState, 'dormant');
  assert.equal(w.repo.getMeta(MAINTENANCE_META.LAZY_AT), w.clock.now);
  const auto3 = w.handle.__debug().maintenance.lastAuto;
  assert.equal(auto3.ran, true);
  assert.equal(auto3.reason, 'lazy');
  assert.deepEqual(auto3.dormant, ['rec_g1_local_old2']);
});

test('G1 daily low-peak sweep: runs once inside the UTC window, a later same-day round is lazy only, the next low-peak day runs the sweep again', async (t) => {
  const w = makeWorld(t, { start: T_SWEEP });
  addCuriosity(w.repo, 'rec_g1_sweep_1', { lastTouchedAt: '2027-05-01T00:00:00.000Z' });

  await w.handle.recall({ ...scope(), query: '渡鸦', topK: 5 });
  assert.equal(w.repo.getRecord('rec_g1_sweep_1').curiosityState, 'dormant');
  assert.equal(w.repo.getMeta(MAINTENANCE_META.SWEEP_DAY), '2027-06-01');
  assert.equal(w.handle.__debug().maintenance.lastAuto.reason, 'sweep');
  assert.equal(w.handle.__debug().maintenance.lastAuto.due.sweep, true);

  // Same UTC day, >1h later (midday): only the rolling lazy round is due.
  w.clock.now = T0;
  addCuriosity(w.repo, 'rec_g1_sweep_2', { lastTouchedAt: '2027-05-01T00:00:00.000Z' });
  await w.handle.recall({ ...scope(), query: '渡鸦', topK: 5 });
  assert.equal(w.repo.getRecord('rec_g1_sweep_2').curiosityState, 'dormant');
  assert.equal(w.handle.__debug().maintenance.lastAuto.reason, 'lazy');
  assert.equal(w.handle.__debug().maintenance.lastAuto.due.sweep, false);
  assert.equal(w.repo.getMeta(MAINTENANCE_META.SWEEP_DAY), '2027-06-01');

  // Next day but outside the low-peak window: the sweep is NOT due (lazy only).
  w.clock.now = '2027-06-02T12:00:00.000Z';
  addCuriosity(w.repo, 'rec_g1_sweep_3', { lastTouchedAt: '2027-05-01T00:00:00.000Z' });
  await w.handle.recall({ ...scope(), query: '渡鸦', topK: 5 });
  assert.equal(w.repo.getRecord('rec_g1_sweep_3').curiosityState, 'dormant');
  assert.equal(w.handle.__debug().maintenance.lastAuto.reason, 'lazy');
  assert.equal(w.handle.__debug().maintenance.lastAuto.due.sweep, false);
  assert.equal(w.repo.getMeta(MAINTENANCE_META.SWEEP_DAY), '2027-06-01');

  // The next low-peak window carries the once-per-day sweep again.
  w.clock.now = '2027-06-03T03:00:00.000Z';
  addCuriosity(w.repo, 'rec_g1_sweep_4', { lastTouchedAt: '2027-05-01T00:00:00.000Z' });
  await w.handle.recall({ ...scope(), query: '渡鸦', topK: 5 });
  assert.equal(w.handle.__debug().maintenance.lastAuto.reason, 'sweep');
  assert.equal(w.handle.__debug().maintenance.lastAuto.due.sweep, true);
  assert.equal(w.repo.getMeta(MAINTENANCE_META.SWEEP_DAY), '2027-06-03');
});

test('G1 gates: non-owner, descriptor paused, global pause and released sessions never run maintenance or write a watermark', async (t) => {
  const w = makeWorld(t);
  addCuriosity(w.repo, 'rec_g1_gate_old', { lastTouchedAt: '2027-05-01T00:00:00.000Z' });
  const assertUntouched = (label) => {
    assert.equal(w.repo.getRecord('rec_g1_gate_old').curiosityState, 'fresh', label);
    assert.equal(w.repo.getMeta(MAINTENANCE_META.LAZY_AT), null, `${label}: no lazy watermark`);
    assert.equal(w.repo.getMeta(MAINTENANCE_META.SWEEP_DAY), null, `${label}: no sweep watermark`);
    assert.equal(w.handle.__debug().maintenance.lastAuto, null, `${label}: no auto round`);
  };

  // Wrong owner channel: Session Gate denies before the recall hook.
  const wrongChannel = await w.handle.recall({
    sessionId: SESSION,
    context: { channelId: 'group:g1' },
    query: '渡鸦',
  });
  assert.equal(wrongChannel.ok, false);
  assert.deepEqual(wrongChannel.errors, ['NOT_OWNER']);
  assertUntouched('wrong channel');

  // Not a bound / owned session.
  const stranger = await w.handle.recall({
    sessionId: 'not-a-session',
    context: { channelId: OWNER_DESK },
    query: '渡鸦',
  });
  assert.equal(stranger.ok, false);
  assertUntouched('stranger session');

  // Owner global pause: the recall is refused before any maintenance.
  w.repo.setMeta('control.global_paused', '1');
  const globallyPaused = await w.handle.recall({ ...scope(), query: '渡鸦' });
  assert.equal(globallyPaused.ok, false);
  assert.deepEqual(globallyPaused.errors, ['NOT_OWNER']);
  assertUntouched('global pause');
  w.repo.setMeta('control.global_paused', '0');

  // Descriptor-level pause.
  w.flags.paused = true;
  const paused = await w.handle.recall({ ...scope(), query: '渡鸦' });
  assert.equal(paused.ok, false);
  assertUntouched('descriptor pause');
  w.flags.paused = false;

  // Released binding.
  w.handle.releaseSession(SESSION);
  const released = await w.handle.recall({ ...scope(), query: '渡鸦' });
  assert.equal(released.ok, false);
  assertUntouched('released session');

  // The explicit combined entry is gated the same way (no session/context pass).
  const denied = w.handle.internal.maintenance.runDue({ sessionId: SESSION, context: { channelId: OWNER_DESK } });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'NOT_OWNER');
  assertUntouched('explicit combined runDue');
});

test('G1 auto sweep: a due Encounter TTL and contradiction expireDue both run on the same recall round; the anchor is expired by expireDue (decay never touches anchors)', async (t) => {
  const w = makeWorld(t);
  const recorded = w.handle.internal.record_encounter({
    ...scope(),
    opKey: w.op('g1-enc'),
    sourceKind: 'world_look',
    sourceRef: 'world:look:g1',
    observedCue: '窗台上停着一只没见过的虫',
  });
  assert.equal(recorded.ok, true, JSON.stringify(recorded));
  const encounter = w.repo.getEncounter(recorded.encounterId);
  assert.equal(encounter.state, 'noticed');
  assert.equal(encounter.ttlAt, isoAt(msOf(T0) + DAY_MS));

  addAnchor(w.repo, 'rec_g1_anchor_due', {
    expiresAt: '2027-06-01T00:00:00.000Z',
    validTo: null,
  });

  w.clock.now = isoAt(msOf(T0) + DAY_MS + HOUR_MS); // 25h later
  const recalled = await w.handle.recall({ ...scope(), query: '渡鸦', topK: 5 });
  assert.equal(recalled.ok, true);

  assert.equal(w.repo.getEncounter(recorded.encounterId).state, 'expired');
  assert.equal(w.repo.getRecord('rec_g1_anchor_due').state, 'expired');
  const auto = w.handle.__debug().maintenance.lastAuto;
  assert.equal(auto.ok, true);
  assert.equal(auto.ran, true);
  assert.equal(auto.decay.ok, true);
  assert.equal(auto.encounter.ok, true);
  assert.equal(auto.contradiction.ok, true);
  assert.ok(auto.encounter.expired.includes(recorded.encounterId));
  assert.ok(auto.contradiction.expiredIds.includes('rec_g1_anchor_due'));
});

test('G1 provider.runMaintenance is the combined, watermark-aware round: it runs decay + Encounter + contradiction once and reports not-due afterwards', async (t) => {
  const w = makeWorld(t);
  addCuriosity(w.repo, 'rec_g1_provider_old', { lastTouchedAt: '2027-05-01T00:00:00.000Z' });
  addAnchor(w.repo, 'rec_g1_provider_anchor', { expiresAt: '2027-06-01T00:00:00.000Z', validTo: null });
  const recorded = w.handle.internal.record_encounter({
    ...scope(),
    opKey: w.op('g1-provider-enc'),
    sourceKind: 'world_look',
    sourceRef: 'world:look:g1-provider',
    observedCue: '一只从没见过的虫',
  });
  assert.equal(recorded.ok, true);

  // Scan time and provider clock agree here: the default provider-clock scan.
  w.clock.now = isoAt(msOf(T0) + DAY_MS);
  const out = w.provider.runMaintenance();
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.ran, true);
  assert.deepEqual(out.dormant, ['rec_g1_provider_old']);
  assert.equal(out.decay.ok, true);
  assert.equal(out.encounter.ok, true);
  assert.equal(out.contradiction.ok, true);
  assert.ok(out.contradiction.expiredIds.includes('rec_g1_provider_anchor'));
  assert.ok(Array.isArray(out.cooled) && Array.isArray(out.dormant));

  assert.equal(w.repo.getMeta(MAINTENANCE_META.LAZY_AT), w.clock.now);

  const again = w.provider.runMaintenance();
  assert.equal(again.ok, true);
  assert.equal(again.ran, false);
  assert.equal(again.reason, 'not-due');
  assert.deepEqual(again.cooled, []);
  assert.equal(again.decay, null);

  // R8-1b force: the exposed {force:true} really bypasses a warm watermark.
  addCuriosity(w.repo, 'rec_g1_provider_forced', { lastTouchedAt: '2027-05-01T00:00:00.000Z' });
  // (+1 ms changes the decay auto-opKey payload; same-now would replay the
  // previous scan receipt by design even after the throttle is bypassed.)
  const forced = w.provider.runMaintenance({
    force: true,
    now: isoAt(msOf(T0) + DAY_MS + 1),
  });
  assert.equal(forced.ok, true, JSON.stringify(forced));
  assert.equal(forced.ran, true);
  assert.equal(forced.reason, 'forced');
  assert.deepEqual(forced.dormant, ['rec_g1_provider_forced']);
  assert.equal(w.provider.runMaintenance().ran, false);

  // R8-1b opKey inheritance: the combined round derives stable sub-opKeys, so
  // a same-payload replay does not redo the decay/audit.
  addCuriosity(w.repo, 'rec_g1_provider_opkey', { lastTouchedAt: '2027-05-01T00:00:00.000Z' });
  const withKey = w.provider.runMaintenance({ force: true, opKey: 'g1-provider-opkey' });
  assert.equal(withKey.ok, true, JSON.stringify(withKey));
  assert.equal(withKey.ran, true);
  assert.deepEqual(withKey.dormant, ['rec_g1_provider_opkey']);
  assert.deepEqual(withKey.opKeys, {
    decay: 'g1-provider-opkey:decay',
    encounter: 'g1-provider-opkey:encounter',
    contradiction: 'g1-provider-opkey:contradiction',
    sensitiveCards: 'g1-provider-opkey:sensitive-cards',
  });
  const auditsAfterKey = w.repo.findAudits({}).length;
  const replay = w.provider.runMaintenance({ force: true, opKey: 'g1-provider-opkey' });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(w.repo.findAudits({}).length, auditsAfterKey);

  // The contradiction-only provider entry is gated and explicit.
  const contra = w.provider.runContradictionMaintenance({ now: w.clock.now });
  assert.equal(contra.ok, true, JSON.stringify(contra));
  assert.deepEqual(contra.expiredIds, []);
});

// ---------------------------------------------------------------------------
// G3 — turn context auto wiring, trigger authority, association callbacks
// ---------------------------------------------------------------------------

test('G3 turn context: a successful begin_inquiry / record_evidence populates the provider-owned turn context so explore touch works without noteTurnContext', async (t) => {
  const w = makeWorld(t);
  addCuriosity(w.repo, 'rec_g3_touch_1');
  addCuriosity(w.repo, 'rec_g3_touch_2');
  const q = seedQuestion(w.repo, { herWords: '渡鸦真的能记住人脸吗？' });

  const projected = await w.handle.internal.projectForStep({
    ...scope(),
    query: '渡鸦',
    mode: 'mixed',
    projection: { turnId: 'gap-turn-context', sections: [], context: [] },
  });
  assert.equal(projected.ok, true);
  assert.equal(projected.turnId, 'gap-turn-context');

  const started = w.handle.internal.begin_inquiry({
    ...scope(),
    opKey: w.op('g3-begin'),
    questionId: q.questionId,
    trigger: 'manual', // untrusted self-report on the provider-private path
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  const ctx1 = w.handle.internal.getTurnContext({ ...scope(), turnId: 'gap-turn-context' });
  assert.deepEqual(ctx1.inquiryIds, [started.inquiryId]);
  assert.deepEqual(ctx1.evidenceIds, []);

  // No manual noteTurnContext: the provider-populated context alone admits explore.
  const touched = w.handle.internal.curiosity_touch({
    ...scope(),
    recordId: 'rec_g3_touch_1',
    via: 'explore',
    success: true,
    sourceRef: `inquiry:${started.inquiryId}`,
    inquiryId: started.inquiryId,
    attemptId: 'g3-explore-attempt-1',
  });
  assert.equal(touched.ok, true, JSON.stringify(touched));
  assert.equal(touched.applied, true);
  assert.equal(w.repo.getRecord('rec_g3_touch_1').touchCount, 1);

  const recorded = w.handle.internal.record_evidence({
    ...scope(),
    opKey: w.op('g3-evidence'),
    inquiryId: started.inquiryId,
    questionId: q.questionId,
    kind: 'said',
    quote: '渡鸦能记住人脸。',
    accessedAt: T0,
  });
  assert.equal(recorded.ok, true, JSON.stringify(recorded));
  const ctx2 = w.handle.internal.getTurnContext({ ...scope(), turnId: 'gap-turn-context' });
  assert.deepEqual(ctx2.inquiryIds, [started.inquiryId]);
  assert.deepEqual(ctx2.evidenceIds, [recorded.evidenceId]);

  // An evidenceId from the same turn also satisfies explore.
  const touchedByEvidence = w.handle.internal.curiosity_touch({
    ...scope(),
    recordId: 'rec_g3_touch_2',
    via: 'explore',
    success: true,
    sourceRef: `evidence:${recorded.evidenceId}`,
    evidenceId: recorded.evidenceId,
    attemptId: 'g3-explore-attempt-2',
  });
  assert.equal(touchedByEvidence.ok, true, JSON.stringify(touchedByEvidence));
  assert.equal(touchedByEvidence.applied, true);
  assert.equal(w.repo.getRecord('rec_g3_touch_2').touchCount, 1);
});

test('G3 M15-09 trigger authority: every handle begin_inquiry entry normalises a caller manual claim and the UTC-day automatic quota applies', async (t) => {
  const w = makeWorld(t);
  const q1 = seedQuestion(w.repo);
  const q2 = seedQuestion(w.repo);
  const q3 = seedQuestion(w.repo);

  const first = w.handle.internal.begin_inquiry({
    ...scope(),
    opKey: w.op('g3-trigger-1'),
    questionId: q1.questionId,
    trigger: 'manual',
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(w.repo.getInquiry(first.inquiryId).trigger, 'interest-gate',
    'provider-private entry normalises a self-reported manual trigger to automatic');

  const second = w.handle.internal.begin_inquiry({
    ...scope(),
    opKey: w.op('g3-trigger-2'),
    questionId: q2.questionId,
    trigger: 'manual',
  });
  assert.equal(second.ok, false);
  assert.equal(second.code, 'BUDGET', 'the UTC-day automatic inquiry quota is enforced');
  assert.equal(w.repo.getQuestion(q2.questionId).state, 'open');

  // Round-8 review B5: handle.write is NOT exempt either. Its nested-request
  // route shares the same write() normalisation as the internal entry.
  const hostManual = w.handle.write({
    ...scope(),
    action: 'begin_inquiry',
    request: {
      opKey: w.op('g3-trigger-host'),
      questionId: q2.questionId,
      trigger: 'manual',
    },
  });
  assert.equal(hostManual.ok, false, JSON.stringify(hostManual));
  assert.equal(hostManual.code, 'BUDGET');
  assert.equal(w.repo.getQuestion(q2.questionId).state, 'open');

  // Flat/top-level caller fields go through the same normalisation.
  const hostFlat = w.handle.write({
    ...scope(),
    action: 'begin_inquiry',
    opKey: w.op('g3-trigger-host-flat'),
    questionId: q2.questionId,
    trigger: 'manual',
  });
  assert.equal(hostFlat.ok, false, JSON.stringify(hostFlat));
  assert.equal(hostFlat.code, 'BUDGET');

  // The next UTC day resets the automatic quota; a manual claim is still
  // normalised to interest-gate on the host write route.
  w.clock.now = '2027-06-02T12:00:00.000Z';
  const nextDay = w.handle.write({
    ...scope(),
    action: 'begin_inquiry',
    opKey: w.op('g3-trigger-next-day-write'),
    questionId: q3.questionId,
    trigger: 'manual',
  });
  assert.equal(nextDay.ok, true, JSON.stringify(nextDay));
  assert.equal(nextDay.trigger, 'interest-gate');
  assert.equal(w.repo.getInquiry(nextDay.inquiryId).trigger, 'interest-gate');

  // A second same-day internal begin (even with trigger:'revisit') is BUDGET.
  const q4 = seedQuestion(w.repo);
  const secondSameDay = w.handle.internal.begin_inquiry({
    ...scope(),
    opKey: w.op('g3-trigger-second-same-day'),
    questionId: q4.questionId,
    trigger: 'revisit',
  });
  assert.equal(secondSameDay.ok, false);
  assert.equal(secondSameDay.code, 'BUDGET');
});

test('G3 association -> Projection callbacks: same-turn candidates become real callback clues under callbackAllowance (mixed 1, task 0, no second callback) and followed -> searched is driven by begin_inquiry', async (t) => {
  const w = makeWorld(t, { providerOptions: { recallPort: INERT_RECALL } });
  addCuriosity(w.repo, 'rec_g3_raven', { gist: '渡鸦能记住人脸，实验记录持续数年' });
  addCuriosity(w.repo, 'rec_g3_bee', {
    gist: '蜜蜂用八字舞告诉同伴花蜜的方向',
    herWords: '蜜蜂怎么交流',
  });
  addEdge(w.repo, 'edge_g3_raven_bee', 'rec_g3_raven', 'rec_g3_bee');

  const first = await w.handle.internal.projectForStep({
    ...scope(),
    query: '渡鸦',
    mode: 'mixed',
    projection: { turnId: 'gap-cb-turn-1', sections: [], context: [] },
  });
  assert.equal(first.ok, true);
  assert.equal(first.clues.filter((clue) => clue.kind === 'callback').length, 0);

  const assoc = w.handle.internal.associate({
    ...scope(),
    opKey: w.op('g3-cb-assoc'),
    cue: '渡鸦',
    limit: 2,
  });
  assert.equal(assoc.ok, true, JSON.stringify(assoc));
  assert.equal(assoc.candidates.length, 1);
  assert.equal(assoc.candidates[0].targetMemoryId, 'rec_g3_bee');
  assert.equal(assoc.candidates[0].status, 'suggested');

  // The real provider projection now pulls the same-turn candidate in as a
  // callback clue; the Projection's own recordFilter/DNM and quota apply.
  const withCallback = await w.handle.internal.projectForStep({
    ...scope(),
    query: '渡鸦',
    mode: 'mixed',
    projection: { turnId: 'gap-cb-turn-1', sections: [], context: [] },
  });
  assert.equal(withCallback.ok, true);
  const callbackClues = withCallback.clues.filter((clue) => clue.kind === 'callback');
  assert.equal(callbackClues.length, 1, JSON.stringify(withCallback.clues));
  assert.equal(callbackClues[0].id, 'rec_g3_bee');
  assert.equal(withCallback.state.callbackUsed, 1);
  // Merely being shown does not change the candidate status.
  assert.equal(
    w.handle.internal.association.state(scope()).candidates.find((c) => c.id === assoc.candidates[0].id).status,
    'suggested',
  );

  // Same turn again: the callback quota is spent -> no second callback.
  const repeat = await w.handle.internal.projectForStep({
    ...scope(),
    query: '渡鸦',
    mode: 'mixed',
    projection: { turnId: 'gap-cb-turn-1', sections: [], context: [] },
  });
  assert.equal(repeat.ok, true);
  assert.equal(repeat.clues.filter((clue) => clue.kind === 'callback').length, 0);
  assert.equal(repeat.state.callbackUsed, 1);

  // task mode: callbackAllowance is 0 even with a same-turn candidate.
  const taskProjection = await w.handle.internal.projectForStep({
    ...scope(),
    query: '渡鸦',
    mode: 'task',
    projection: { turnId: 'gap-cb-turn-task', sections: [], context: [] },
  });
  assert.equal(taskProjection.ok, true);
  assert.equal(taskProjection.mode, 'task');
  const taskAssoc = w.handle.internal.associate({
    ...scope(),
    opKey: w.op('g3-cb-task-assoc'),
    cue: '渡鸦',
    limit: 2,
  });
  assert.equal(taskAssoc.ok, true, JSON.stringify(taskAssoc));
  assert.equal(taskAssoc.candidates.length, 1);
  const taskAgain = await w.handle.internal.projectForStep({
    ...scope(),
    query: '渡鸦',
    mode: 'task',
    projection: { turnId: 'gap-cb-turn-task', sections: [], context: [] },
  });
  assert.equal(taskAgain.ok, true);
  assert.equal(taskAgain.clues.filter((clue) => clue.kind === 'callback').length, 0);
  assert.equal(taskAgain.state.callbackUsed, 0);

  // followed -> searched: a successful begin_inquiry in the same turn marks
  // the followed candidate searched automatically (no manual markCandidate).
  const searchedTurn = await w.handle.internal.projectForStep({
    ...scope(),
    query: '渡鸦',
    mode: 'mixed',
    projection: { turnId: 'gap-cb-turn-searched', sections: [], context: [] },
  });
  assert.equal(searchedTurn.ok, true);
  const assoc2 = w.handle.internal.associate({
    ...scope(),
    opKey: w.op('g3-cb-searched-assoc'),
    cue: '渡鸦',
    limit: 2,
  });
  assert.equal(assoc2.ok, true, JSON.stringify(assoc2));
  const candidate2 = assoc2.candidates[0];
  const followed = w.handle.internal.record_understanding({
    ...scope(),
    opKey: w.op('g3-cb-followed'),
    candidateId: candidate2.id,
    herWords: '它们都在讲动物怎么认路。',
    sourceIds: ['rec_g3_raven'],
    uncertainty: '只是联想。',
    claims: [],
    followed: true,
  });
  assert.equal(followed.ok, true, JSON.stringify(followed));
  assert.equal(followed.status, 'followed');

  const q = seedQuestion(w.repo);
  const started = w.handle.internal.begin_inquiry({
    ...scope(),
    opKey: w.op('g3-cb-begin'),
    questionId: q.questionId,
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  const stateAfter = w.handle.internal.association.state(scope());
  assert.equal(
    stateAfter.candidates.find((candidate) => candidate.id === candidate2.id).status,
    'searched',
  );
});

test('M15-10 handle wiring: appraise conflictsWith opens a contradiction through the real handle, gated contradiction.resolve works, and non-owner/global-pause entries fail closed', async (t) => {
  const w = makeWorld(t);
  const openQuestion = (opKey, herWords) => {
    const opened = w.handle.write({
      ...scope(),
      action: 'open_question',
      request: {
        opKey,
        herWords,
        whyInteresting: '想知道答案',
        gap: { known: [], missing: '能记多久', guesses: [] },
        whyNow: '此刻想问',
      },
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    return opened;
  };
  const appraise = (request) => {
    const out = w.handle.write({ ...scope(), action: 'appraise_and_commit', request });
    assert.equal(out.ok, true, JSON.stringify(out));
    return out;
  };

  const q1 = openQuestion(w.op('g3-c-open-1'), '渡鸦真的记得住人脸吗？我想知道。');
  const old = appraise({
    opKey: w.op('g3-c-appraise-1'),
    questionId: q1.questionId,
    herWords: '原来渡鸦能记好几年。',
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: '渡鸦能记住人脸' },
  });

  const q2 = openQuestion(w.op('g3-c-open-2'), '渡鸦的记忆能维持多久？');
  const conflicting = appraise({
    opKey: w.op('g3-c-appraise-2'),
    questionId: q2.questionId,
    herWords: '新说法是渡鸦只能记几个月。',
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: '渡鸦只能记住几个月的脸' },
    conflictsWith: [old.recordId],
  });
  assert.ok(conflicting.contradictionId);
  assert.equal(w.repo.getContradiction(conflicting.contradictionId).state, 'open');
  assert.equal(w.repo.getRecord(old.recordId).state, 'disputed');
  assert.equal(w.repo.getRecord(conflicting.recordId).state, 'disputed');

  // Same Session Gate / global pause rules as every other handle entry.
  const wrongChannel = w.handle.internal.contradiction.resolve({
    sessionId: SESSION,
    context: { channelId: 'group:g1' },
    opKey: w.op('g3-c-resolve-wrong'),
    contradictionId: conflicting.contradictionId,
    resolution: 'provisional',
  });
  assert.equal(wrongChannel.ok, false);
  assert.equal(wrongChannel.code, 'NOT_OWNER');

  w.repo.setMeta('control.global_paused', '1');
  const paused = w.handle.internal.contradiction.resolve({
    ...scope(),
    opKey: w.op('g3-c-resolve-paused'),
    contradictionId: conflicting.contradictionId,
    resolution: 'provisional',
  });
  assert.equal(paused.ok, false);
  assert.equal(paused.code, 'NOT_OWNER');
  w.repo.setMeta('control.global_paused', '0');

  const resolved = w.handle.internal.contradiction.resolve({
    ...scope(),
    opKey: w.op('g3-c-resolve'),
    contradictionId: conflicting.contradictionId,
    resolution: 'provisional',
  });
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  assert.equal(w.repo.getContradiction(conflicting.contradictionId).resolution, 'provisional');
  assert.equal(w.repo.getRecord(old.recordId).state, 'provisional');
  assert.equal(w.repo.getRecord(conflicting.recordId).state, 'provisional');

  // Automatic contradiction expiry via the next owner:desk round.
  addAnchor(w.repo, 'rec_g3_anchor_expire', {
    state: 'provisional',
    expiresAt: '2027-06-01T00:00:00.000Z',
    validTo: null,
  });
  w.clock.now = isoAt(msOf(T0) + HOUR_MS);
  await w.handle.recall({ ...scope(), query: '渡鸦', topK: 5 });
  assert.equal(w.repo.getRecord('rec_g3_anchor_expire').state, 'expired');
  assert.ok(
    w.handle.__debug().maintenance.lastAuto.contradiction.expiredIds
      .includes('rec_g3_anchor_expire'),
  );
});

test('G3 manual evidence path keeps working when begin came from the host write contract', async (t) => {
  const w = makeWorld(t);
  const q = seedQuestion(w.repo);
  const projected = await w.handle.internal.projectForStep({
    ...scope(),
    query: '渡鸦',
    mode: 'mixed',
    projection: { turnId: 'gap-host-turn', sections: [], context: [] },
  });
  assert.equal(projected.ok, true);

  const started = w.handle.write({
    ...scope(),
    action: 'begin_inquiry',
    request: { opKey: w.op('g3-host-begin'), questionId: q.questionId, trigger: 'manual' },
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  const ctx = w.handle.internal.getTurnContext({ ...scope(), turnId: 'gap-host-turn' });
  assert.deepEqual(ctx.inquiryIds, [started.inquiryId]);
  assert.equal(w.repo.getInquiry(started.inquiryId).trigger, 'interest-gate');
});

// ---------------------------------------------------------------------------
// Round-8 review fixes — replay isolation, cold-start semantics, clock
// rollback, evidence-lifecycle provider entry
// ---------------------------------------------------------------------------

test('B4/R8-2 replay: a replayed begin_inquiry / record_evidence never writes the current turn context or advances a followed candidate; the old inquiryId cannot admit explore', async (t) => {
  const w = makeWorld(t, { providerOptions: { recallPort: INERT_RECALL } });
  addCuriosity(w.repo, 'rec_replay_raven', { gist: '渡鸦能记住人脸，实验记录持续数年' });
  addCuriosity(w.repo, 'rec_replay_bee', {
    gist: '蜜蜂用八字舞告诉同伴花蜜的方向',
    herWords: '蜜蜂怎么交流',
  });
  addEdge(w.repo, 'edge_replay_raven_bee', 'rec_replay_raven', 'rec_replay_bee');
  const q = seedQuestion(w.repo);

  // Turn A: begin + evidence legitimately fill turn A's context.
  const projA = await w.handle.internal.projectForStep({
    ...scope(),
    query: '渡鸦',
    mode: 'mixed',
    projection: { turnId: 'r8-replay-turn-A', sections: [], context: [] },
  });
  assert.equal(projA.ok, true);
  const begun = w.handle.internal.begin_inquiry({
    ...scope(),
    opKey: 'r8-replay-begin',
    questionId: q.questionId,
    trigger: 'manual',
  });
  assert.equal(begun.ok, true, JSON.stringify(begun));
  const recorded = w.handle.internal.record_evidence({
    ...scope(),
    opKey: 'r8-replay-evidence',
    inquiryId: begun.inquiryId,
    questionId: q.questionId,
    kind: 'said',
    quote: '渡鸦能记住人脸。',
    accessedAt: T0,
  });
  assert.equal(recorded.ok, true, JSON.stringify(recorded));
  const ctxA = w.handle.internal.getTurnContext({ ...scope(), turnId: 'r8-replay-turn-A' });
  assert.deepEqual(ctxA.inquiryIds, [begun.inquiryId]);
  assert.deepEqual(ctxA.evidenceIds, [recorded.evidenceId]);

  // Turn B: fresh context; associate + followed candidate.
  const projB = await w.handle.internal.projectForStep({
    ...scope(),
    query: '渡鸦',
    mode: 'mixed',
    projection: { turnId: 'r8-replay-turn-B', sections: [], context: [] },
  });
  assert.equal(projB.ok, true);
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
    sourceIds: ['rec_replay_raven'],
    uncertainty: '只是联想。',
    claims: [],
    followed: true,
  });
  assert.equal(followed.ok, true, JSON.stringify(followed));
  assert.equal(followed.status, 'followed');
  const ctxBBefore = w.handle.internal.getTurnContext({ ...scope(), turnId: 'r8-replay-turn-B' });
  assert.deepEqual(ctxBBefore.inquiryIds, []);
  assert.deepEqual(ctxBBefore.evidenceIds, []);

  // Replay turn A's begin_inquiry inside turn B: same payload -> replayed.
  const replayBegin = w.handle.internal.begin_inquiry({
    ...scope(),
    opKey: 'r8-replay-begin',
    questionId: q.questionId,
    trigger: 'manual',
  });
  assert.equal(replayBegin.ok, true, JSON.stringify(replayBegin));
  assert.equal(replayBegin.replayed, true);
  assert.equal(replayBegin.inquiryId, begun.inquiryId);
  const ctxBAfterBegin = w.handle.internal.getTurnContext({ ...scope(), turnId: 'r8-replay-turn-B' });
  assert.deepEqual(ctxBAfterBegin.inquiryIds, [], 'replay must not inject the old inquiryId into turn B');
  assert.equal(
    w.handle.internal.association.state(scope()).candidates.find((item) => item.id === candidate.id).status,
    'followed',
    'replay must not advance the new turn candidate to searched',
  );

  // The old inquiryId cannot satisfy explore in turn B.
  const blockedExplore = w.handle.internal.curiosity_touch({
    ...scope(),
    recordId: 'rec_replay_raven',
    via: 'explore',
    success: true,
    sourceRef: 'inquiry:old-replayed',
    inquiryId: begun.inquiryId,
    attemptId: 'r8-replay-explore-1',
  });
  assert.equal(blockedExplore.ok, true, JSON.stringify(blockedExplore));
  assert.equal(blockedExplore.applied, false);
  assert.equal(blockedExplore.code, 'INQUIRY_NOT_IN_CONTEXT');

  // Replay turn A's record_evidence inside turn B: no evidenceId injection.
  const replayEvidence = w.handle.internal.record_evidence({
    ...scope(),
    opKey: 'r8-replay-evidence',
    inquiryId: begun.inquiryId,
    questionId: q.questionId,
    kind: 'said',
    quote: '渡鸦能记住人脸。',
    accessedAt: T0,
  });
  assert.equal(replayEvidence.ok, true, JSON.stringify(replayEvidence));
  assert.equal(replayEvidence.replayed, true);
  const ctxBAfterEvidence = w.handle.internal.getTurnContext({ ...scope(), turnId: 'r8-replay-turn-B' });
  assert.deepEqual(ctxBAfterEvidence.inquiryIds, []);
  assert.deepEqual(ctxBAfterEvidence.evidenceIds, []);
  assert.equal(
    w.handle.internal.association.state(scope()).candidates.find((item) => item.id === candidate.id).status,
    'followed',
  );
});

test('R8-1 clock rollback: a backward provider clock does not lock the lazy watermark; the next owner:desk recall is due and runs maintenance', async (t) => {
  const w = makeWorld(t);
  addCuriosity(w.repo, 'rec_r8_rollback_1', { lastTouchedAt: '2027-05-01T00:00:00.000Z' });
  await w.handle.recall({ ...scope(), query: '渡鸦', topK: 5 });
  assert.equal(w.repo.getRecord('rec_r8_rollback_1').curiosityState, 'dormant');
  assert.equal(w.repo.getMeta(MAINTENANCE_META.LAZY_AT), T0);

  // Clock correction moves the provider now BACKWARDS by two hours.
  w.clock.now = isoAt(msOf(T0) - 2 * HOUR_MS);
  addCuriosity(w.repo, 'rec_r8_rollback_2', { lastTouchedAt: '2027-05-01T00:00:00.000Z' });
  const recalled = await w.handle.recall({ ...scope(), query: '渡鸦', topK: 5 });
  assert.equal(recalled.ok, true);
  const auto = w.handle.__debug().maintenance.lastAuto;
  assert.equal(auto.ran, true, 'a backward clock must still allow the lazy round');
  assert.equal(auto.reason, 'lazy');
  assert.equal(w.repo.getRecord('rec_r8_rollback_2').curiosityState, 'dormant');
  assert.equal(w.repo.getMeta(MAINTENANCE_META.LAZY_AT), w.clock.now);
});

test('B3 cold start: the first owner:desk recall IS a lazy maintenance round (time-derived decay + am_meta allowed; touch fields unchanged), while 50 injections stay exactly read-only', async (t) => {
  const w = makeWorld(t);
  addCuriosity(w.repo, 'rec_cold_old', { lastTouchedAt: '2027-05-01T00:00:00.000Z' });
  // Truly cold: no prior handle.write / recall has warmed the watermark.
  assert.equal(w.repo.getMeta(MAINTENANCE_META.LAZY_AT), null);
  const before = w.repo.getRecord('rec_cold_old');
  assert.equal(before.curiosityState, 'fresh');

  const recalled = await w.handle.recall({ ...scope(), query: '渡鸦', topK: 5 });
  assert.equal(recalled.ok, true);
  const after = w.repo.getRecord('rec_cold_old');
  // Maintenance exception: recall is a lazy maintenance round, so the
  // absolute-age decay and the am_meta watermark may change on a cold recall.
  assert.equal(after.curiosityState, 'dormant');
  assert.equal(w.repo.getMeta(MAINTENANCE_META.LAZY_AT), T0);
  // ...but the touch fields never do.
  assert.equal(after.lastTouchedAt, before.lastTouchedAt);
  assert.equal(after.touchCount, before.touchCount);
  assert.deepEqual(after.touchKinds, before.touchKinds);
  assert.equal(w.repo.findTouches({}).length, 0);

  // 50 later recalls inside the same watermarked hour leave every row alone.
  const warmBefore = structuredClone(w.repo.findRecords({}));
  const warmMeta = w.repo.listMeta();
  for (let i = 0; i < 50; i += 1) {
    const out = await w.handle.recall({ ...scope(), query: '渡鸦', topK: 5 });
    assert.equal(out.ok, true);
  }
  assert.deepEqual(w.repo.findRecords({}), warmBefore);
  assert.deepEqual(w.repo.listMeta(), warmMeta);

  // 50 pure injections (projectForStep) remain strictly read-only even on the
  // cold-start turn-state path.
  const injectBefore = structuredClone(w.repo.findRecords({}));
  const injectMeta = w.repo.listMeta();
  const auditsBefore = w.repo.findAudits({}).length;
  for (let i = 0; i < 50; i += 1) {
    const turnId = `cold-inject-${i}`;
    const out = await w.handle.internal.projectForStep({
      ...scope(),
      query: '渡鸦',
      mode: ['companion', 'task', 'mixed'][i % 3],
      projection: { turnId, sections: [], context: [] },
      turnId,
    });
    assert.equal(out.ok, true);
  }
  assert.deepEqual(w.repo.findRecords({}), injectBefore);
  assert.deepEqual(w.repo.listMeta(), injectMeta);
  assert.equal(w.repo.findAudits({}).length, auditsBefore);
});

test('G4 evidence lifecycle: gated handle.internal.evidence.retract / restore / markStale recompute a real active record and refuse non-owner / global pause', async (t) => {
  const snapshotByUrl = {
    'https://example.test/g4-evidence-1': { hash: 'sha256:g4-1', ref: 'snapshot:g4-1' },
    'https://example.test/g4-evidence-2': { hash: 'sha256:g4-2', ref: 'snapshot:g4-2' },
  };
  const w = makeWorld(t, {
    providerOptions: {
      allowActive: true,
      fetchTransport: (args) => ({ ok: true, snapshot: snapshotByUrl[args.url] }),
    },
  });
  const opened = w.handle.write({
    ...scope(),
    action: 'open_question',
    request: {
      opKey: w.op('g4-open'),
      herWords: '渡鸦能记住人脸多久？',
      whyInteresting: '想知道答案',
      gap: { known: [], missing: '能记多久', guesses: [] },
      whyNow: '此刻想问',
    },
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const started = w.handle.internal.begin_inquiry({
    ...scope(),
    opKey: w.op('g4-begin'),
    questionId: opened.questionId,
  });
  assert.equal(started.ok, true, JSON.stringify(started));

  const evidenceIds = [];
  let evidenceIndex = 0;
  for (const url of Object.keys(snapshotByUrl)) {
    evidenceIndex += 1;
    const index = evidenceIndex;
    const fetched = w.handle.internal.curiosity_fetch({
      ...scope(),
      opKey: w.op(`g4-fetch-${index}`),
      inquiryId: started.inquiryId,
      url,
    });
    assert.equal(fetched.ok, true, JSON.stringify(fetched));
    assert.ok(fetched.step.snapshotProof);
    const recorded = w.handle.internal.record_evidence({
      ...scope(),
      opKey: w.op(`g4-record-${index}`),
      inquiryId: started.inquiryId,
      questionId: opened.questionId,
      kind: 'web',
      url,
      quote: `Ravens remember human faces, evidence ${index}.`,
      accessedAt: T0,
      credibility: 0.8,
      verification: 'snapshot_verified',
      snapshotProof: fetched.step.snapshotProof,
    });
    assert.equal(recorded.ok, true, JSON.stringify(recorded));
    assert.equal(recorded.evidence.verification, 'snapshot_verified');
    evidenceIds.push(recorded.evidenceId);
  }
  const appraised = w.handle.write({
    ...scope(),
    action: 'appraise_and_commit',
    request: {
      opKey: w.op('g4-appraise'),
      questionId: opened.questionId,
      herWords: '两条核实过的网页都说渡鸦能记住人脸。',
      curious: true,
      decision: 'commit',
      candidate: { kind: 'semantic', gist: '渡鸦能记住人脸（两条快照核实）' },
    },
  });
  assert.equal(appraised.ok, true, JSON.stringify(appraised));
  assert.equal(appraised.record.state, 'active');
  assert.equal(appraised.record.evidenceIds.length, 2);
  const recordId = appraised.recordId;

  // Wrong-channel / global-pause entry refusals write nothing.
  const wrongChannel = w.handle.internal.evidence.retract({
    sessionId: SESSION,
    context: { channelId: 'group:g1' },
    opKey: w.op('g4-retract-wrong'),
    evidenceId: evidenceIds[0],
    actor: 'owner',
    reason: 'wrong channel',
  });
  assert.equal(wrongChannel.ok, false);
  assert.equal(wrongChannel.code, 'NOT_OWNER');
  assert.equal(w.repo.getEvidence(evidenceIds[0]).state, 'active');

  w.repo.setMeta('control.global_paused', '1');
  const paused = w.handle.internal.evidence.retract({
    ...scope(),
    opKey: w.op('g4-retract-paused'),
    evidenceId: evidenceIds[0],
    actor: 'owner',
    reason: 'global pause',
  });
  assert.equal(paused.ok, false);
  assert.equal(paused.code, 'NOT_OWNER');
  assert.equal(w.repo.getEvidence(evidenceIds[0]).state, 'active');
  w.repo.setMeta('control.global_paused', '0');

  // The gated retract: actor 'user' is normalised to the ledger actor owner;
  // the active record drops to provisional with recomputed confidence.
  const retracted = w.handle.internal.evidence.retract({
    ...scope(),
    opKey: w.op('g4-retract'),
    evidenceId: evidenceIds[0],
    actor: 'user',
    reason: '原网页已删除，撤回该来源',
  });
  assert.equal(retracted.ok, true, JSON.stringify(retracted));
  assert.equal(retracted.changed, true);
  assert.equal(retracted.actor, 'owner');
  assert.equal(w.repo.getEvidence(evidenceIds[0]).state, 'retracted');
  assert.equal(w.repo.getRecord(recordId).state, 'provisional');
  assert.ok(w.repo.getRecord(recordId).confidence < appraised.record.confidence);
  const recalled = await w.handle.recall({ ...scope(), query: '渡鸦', topK: 5 });
  const hit = recalled.hits.find((entry) => entry.record.id === recordId);
  assert.ok(hit, 'the downgraded record is still recalled (provisional)');
  assert.equal(hit.record.state, 'provisional');

  // Explicit review restore: snapshot_verified evidence can re-earn active.
  const restored = w.handle.internal.evidence.restore({
    ...scope(),
    opKey: w.op('g4-restore'),
    evidenceId: evidenceIds[0],
    actor: 'owner',
    reason: '复核确认来源仍有效',
    reviewed: true,
  });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(w.repo.getEvidence(evidenceIds[0]).state, 'active');
  assert.equal(w.repo.getRecord(recordId).state, 'active');

  // markStale on the other evidence downgrades the record again.
  const stale = w.handle.internal.evidence.markStale({
    ...scope(),
    opKey: w.op('g4-stale'),
    evidenceId: evidenceIds[1],
    actor: 'her',
    reason: '页面内容已变更',
  });
  assert.equal(stale.ok, true, JSON.stringify(stale));
  assert.equal(w.repo.getEvidence(evidenceIds[1]).state, 'stale');
  assert.equal(w.repo.getRecord(recordId).state, 'provisional');
});
