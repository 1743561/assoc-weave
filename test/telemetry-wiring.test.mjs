import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import {
  createTelemetryCollector,
  summarizeTelemetry,
  TELEMETRY_RECALL_DISTINCT_CAP,
} from '../src/telemetry/collector.mjs';
import { validateMetricEvent } from '../src/telemetry/metrics.mjs';

const T0 = '2027-04-01T09:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSION = 'telemetry-desk-1';
const HER_WORDS = '渡鸦真的记得住人脸吗？我想知道能记多久。';
const WHY_INTERESTING = '我想知道渡鸦能记多久';
const WHY_NOW = '这一轮她自己问起';
const GAP = { known: ['渡鸦会认人'], missing: '能记多久', guesses: ['也许几个月'] };
const APPRAISAL_WORDS = '原来能记好几年，不过实验只有 12 只鸟';
const CANDIDATE = { kind: 'semantic', gist: '渡鸦能记住人脸，实验记录持续数年' };
const DAY_MS = 24 * 60 * 60 * 1000;

let writeSeq = 0;

function isoAfterDays(days) {
  return new Date(Date.parse(T0) + days * DAY_MS).toISOString();
}

function makeDescriptor(clock, options = {}) {
  const ownerId = options.ownerId ?? 'telemetry-owner-id';
  const session = options.session ?? SESSION;
  const flags = { enabled: true, paused: false };
  const ledger = [{ id: session, context: { channelId: OWNER_DESK } }];
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:telemetry-wiring',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId,
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => flags.enabled,
    isPaused: () => flags.paused,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => id === session,
    sessions: () => ledger,
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r-telemetry' }),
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

function makeWorld(t) {
  const clock = { now: T0 };
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => clock.now });
  t.after(() => repo.close());
  const provider = createAssociativeMemoryProvider({ repository: repo, now: () => clock.now });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(makeDescriptor(clock));
  const bound = handle.bindSession(SESSION, { channelId: OWNER_DESK });
  assert.equal(bound.ok, true);
  const scope = { sessionId: SESSION, context: { channelId: OWNER_DESK } };
  return { db, repo, provider, handle, scope, clock };
}

function writeOpen(handle, scope, overrides = {}) {
  const opened = handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: `telemetry-open-${++writeSeq}`,
      herWords: HER_WORDS,
      whyInteresting: WHY_INTERESTING,
      gap: GAP,
      whyNow: WHY_NOW,
      ...overrides,
    },
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  return opened;
}

function writeAppraise(handle, scope, questionId, overrides = {}) {
  return handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: {
      opKey: `telemetry-appraise-${++writeSeq}`,
      questionId,
      herWords: APPRAISAL_WORDS,
      curious: true,
      decision: 'commit',
      candidate: CANDIDATE,
      ...overrides,
    },
  });
}

function seedRecord(handle, scope) {
  const opened = writeOpen(handle, scope);
  const appraised = writeAppraise(handle, scope, opened.questionId);
  assert.equal(appraised.ok, true, JSON.stringify(appraised));
  return { opened, appraised, recordId: appraised.recordId };
}

function insertExtraRecord(repo, id, gist) {
  return repo.insertRecord({
    id,
    kind: 'semantic',
    entry: 'curiosity',
    domain: 'world',
    gist,
    herWords: `原话 ${id}`,
    confidence: 0.5,
    importance: 0.5,
    storageStrength: 0.5,
    retrievalStrength: 1.0,
    state: 'active',
    validFrom: T0,
    scope: OWNER_DESK,
    curiosityState: 'fresh',
    lastTouchedAt: T0,
    touchCount: 0,
    touchKinds: [],
    policyVersion: 'v1.1',
    createdAt: T0,
    updatedAt: T0,
  });
}

function insertExtraEdge(repo, id, fromRecordId, toRecordId) {
  return repo.insertAssociationEdge({
    id,
    fromRecordId,
    toRecordId,
    relation: 'thematic',
    why: '当时把两条联系在一起',
    strength: 0.6,
    coActivationCount: 0,
    lastActivatedAt: null,
    createdAt: T0,
    updatedAt: T0,
  });
}

test('telemetry collector: validated in-memory ring, no prose, bounded eviction', () => {
  const collector = createTelemetryCollector({ now: () => T0, maxEvents: 2 });
  assert.equal(collector.emit({ metric: 'write_gate_attempt', at: T0, recordId: 'rec_1', entry: 'curiosity', outcome: 'passed' }), true);
  assert.equal(
    collector.emit({
      metric: 'write_gate_attempt', at: T0, recordId: 'rec_2', entry: 'curiosity',
      outcome: 'not_curious', herWords: '这是不该进指标流的原文',
    }),
    false,
  );
  assert.equal(collector.emit({ metric: 'write_gate_attempt', at: T0, entry: 'curiosity', outcome: 'passed' }), false, 'no join id is rejected');
  assert.equal(collector.emit({ metric: 'write_gate_attempt', at: T0, recordId: 'rec_3', entry: 'curiosity', outcome: 'passed' }), true);
  assert.equal(collector.emit({ metric: 'write_gate_attempt', at: T0, recordId: 'rec_4', entry: 'curiosity', outcome: 'passed' }), true);

  const snap = collector.snapshot();
  assert.equal(snap.events.length, 2);
  assert.equal(snap.counters.accepted, 3);
  assert.equal(snap.counters.invalid, 2);
  assert.equal(snap.counters.evicted, 1);
  assert.equal(JSON.stringify(snap.events).includes('原文'), false);
  for (const event of snap.events) assert.equal(validateMetricEvent(event).ok, true);
  // counts/summary are LIFETIME totals; the bounded events window is 2.
  assert.equal(snap.summaryScope, 'lifetime');
  assert.equal(snap.counts.write_gate_attempt, 3);
  assert.equal(snap.summary.eventCounts.write_gate_attempt, 3);
  assert.equal(snap.summary.writeGate.denominator, 3);
  assert.equal(snap.window.size, 2);
  assert.equal(snap.window.summary.eventCounts.write_gate_attempt, 2);
  // Snapshot copies are read-only-ish copies: mutating them must not change the ring.
  snap.events[0].recordId = 'mutated';
  assert.notEqual(collector.snapshot().events[0].recordId, 'mutated');

  // Long-run: lifetime counters keep accumulating from the incremental
  // aggregate while the only event storage stays bounded at maxEvents.
  for (let index = 0; index < 600; index += 1) {
    assert.equal(collector.emit({
      metric: 'write_gate_attempt', at: T0, recordId: `bulk_${index}`,
      entry: 'curiosity', outcome: 'passed',
    }), true);
  }
  const bulk = collector.snapshot();
  assert.equal(bulk.events.length, 2);
  assert.equal(bulk.counts.write_gate_attempt, 603);
  assert.equal(bulk.summary.eventCounts.write_gate_attempt, 603);
  assert.equal(bulk.summary.writeGate.denominator, 603);
  assert.equal(bulk.counters.evicted, 601);
});

test('telemetry aggregate bounds key state: recall distinct ids are capped and encounters use counters', () => {
  const collector = createTelemetryCollector({ now: () => T0, maxEvents: 5 });
  const totalRecall = TELEMETRY_RECALL_DISTINCT_CAP + 100;
  for (let index = 0; index < totalRecall; index += 1) {
    assert.equal(collector.emit({
      metric: 'recall_candidate', recordId: `rec_${index}`, mode: 'mixed',
    }), true);
  }
  let snap = collector.snapshot();
  assert.equal(snap.summary.recall.candidates, totalRecall);
  assert.equal(snap.summary.recall.distinctRecords, TELEMETRY_RECALL_DISTINCT_CAP,
    'distinct recall ids are a bounded FIFO set');
  assert.equal(snap.events.length, 5, 'only the bounded window stores event copies');

  for (let index = 0; index < 300; index += 1) {
    assert.equal(collector.emit({
      metric: 'write_gate_attempt', recordId: `wrec_${index}`, opKey: `wop_${index}`,
      entry: 'curiosity', outcome: 'passed',
    }), true);
  }
  for (let index = 0; index < 300; index += 1) {
    assert.equal(collector.emit({ metric: 'encounter_noticed', encounterId: `enc_${index}` }), true);
    assert.equal(collector.emit({
      metric: 'encounter_outcome', encounterId: `enc_${index}`, outcome: 'sparked',
    }), true);
  }
  snap = collector.snapshot();
  assert.equal(snap.summary.writeGate.denominator, 300, 'no unbounded opKey map is required');
  assert.equal(snap.summary.encounter.spark.noticed, 300);
  assert.equal(snap.summary.encounter.spark.sparked, 300);
  assert.equal(snap.summary.encounter.spark.closed, 300);
  assert.equal(snap.summary.encounter.spark.rate, 1);
  assert.equal(snap.counters.invalid, 0);
  assert.equal(snap.events.length, 5);
});

test('X-07 wiring: handle.write emits write_gate_attempt pass/reject; internal.metrics is gated', (t) => {
  const { handle, scope } = makeWorld(t);
  const initial = handle.internal.metrics({ ...scope });
  assert.equal(initial.ok, true);
  assert.equal(initial.schema, 'associative-memory-telemetry.v1');
  assert.equal(initial.wiring, 'PARTIAL');
  assert.equal(initial.counts.write_gate_attempt ?? 0, 0);
  assert.equal(handle.internal.metrics({ sessionId: 'not-bound', context: { channelId: OWNER_DESK } }).ok, false);
  assert.equal(handle.internal.metrics().ok, false, 'no-arg metrics must not use a bound-session fallback');
  assert.equal(handle.internal.metrics({ context: {} }).ok, false, 'metrics needs an explicit sessionId');

  const opened1 = writeOpen(handle, scope);
  assert.equal(handle.internal.metrics({ ...scope }).counts.write_gate_attempt ?? 0, 0, 'open_question is not a gate attempt');
  const notCurious = writeAppraise(handle, scope, opened1.questionId, {
    opKey: 'telemetry-gate-not-curious',
    curious: false,
    decision: 'skip',
  });
  assert.equal(notCurious.ok, false);
  assert.equal(notCurious.code, 'NOT_CURIOUS');

  const opened2 = writeOpen(handle, scope);
  const noHerWords = writeAppraise(handle, scope, opened2.questionId, {
    opKey: 'telemetry-gate-no-her-words',
    herWords: '   ',
  });
  assert.equal(noHerWords.ok, false);
  assert.equal(noHerWords.code, 'NO_HER_WORDS');

  const opened3 = writeOpen(handle, scope);
  const passed = writeAppraise(handle, scope, opened3.questionId, { opKey: 'telemetry-gate-passed' });
  assert.equal(passed.ok, true, JSON.stringify(passed));

  const snap = handle.internal.metrics({ ...scope });
  assert.equal(snap.ok, true);
  assert.equal(snap.summary.writeGate.denominator, 3);
  assert.equal(snap.summary.writeGate.numerator, 1);
  assert.equal(snap.summary.writeGate.outcomes.not_curious, 1);
  assert.equal(snap.summary.writeGate.outcomes.no_her_words, 1);
  assert.ok(Math.abs(snap.summary.writeGate.rate - 1 / 3) < 1e-12);
  assert.ok(snap.events.some((e) => e.metric === 'write_gate_attempt' && e.recordId === passed.recordId));
  assert.equal(snap.counters.invalid, 0, 'all emitted events must pass the envelope whitelist');
  assert.equal(JSON.stringify(snap.events).includes(APPRAISAL_WORDS), false, 'no herWords in telemetry');
  assert.equal(JSON.stringify(snap.events).includes(CANDIDATE.gist), false, 'no gist in telemetry');

  handle.releaseSession(SESSION);
  const afterRelease = handle.internal.metrics({ ...scope });
  assert.equal(afterRelease.ok, false);
  assert.equal(afterRelease.code, 'NOT_OWNER');
});

test('X-07 wiring: telemetry is per-owner; B metrics cannot see A recordId/opKey', (t) => {
  const { provider, handle, scope, clock } = makeWorld(t);
  assert.equal(handle.internal.metrics().ok, false);
  const seeded = seedRecord(handle, scope);
  const snapA = handle.internal.metrics({ ...scope });
  assert.ok(snapA.events.some((event) => event.recordId === seeded.recordId));
  const aGateCount = snapA.counts.write_gate_attempt;
  assert.ok(aGateCount >= 1);

  const handleB = provider.registerConsumer(makeDescriptor(clock, {
    ownerId: 'telemetry-owner-2',
    session: 'telemetry-desk-2',
  }));
  const boundB = handleB.bindSession('telemetry-desk-2', { channelId: OWNER_DESK });
  assert.equal(boundB.ok, true);
  const scopeB = { sessionId: 'telemetry-desk-2', context: { channelId: OWNER_DESK } };
  const snapB0 = handleB.internal.metrics({ ...scopeB });
  assert.equal(snapB0.ok, true, JSON.stringify(snapB0));
  assert.equal(snapB0.events.length, 0, 'B starts with an empty owner-scoped collector');
  assert.equal(snapB0.counts.write_gate_attempt ?? 0, 0);
  assert.equal(JSON.stringify(snapB0).includes(seeded.recordId), false);
  assert.equal(JSON.stringify(snapB0).includes('telemetry-gate'), false);
  assert.equal(handleB.internal.metrics({ ...scope }).ok, false, 'A session is not bound to B handle');

  const openedB = writeOpen(handleB, scopeB);
  const passedB = writeAppraise(handleB, scopeB, openedB.questionId);
  assert.equal(passedB.ok, true, JSON.stringify(passedB));
  const snapB = handleB.internal.metrics({ ...scopeB });
  assert.equal(snapB.summary.writeGate.numerator, 1);
  assert.ok(snapB.events.some((event) => event.recordId === passedB.recordId));
  const bOpKey = snapB.events.find((event) => event.recordId === passedB.recordId)?.opKey;
  assert.equal(typeof bOpKey, 'string');

  const snapA2 = handle.internal.metrics({ ...scope });
  assert.equal(snapA2.counts.write_gate_attempt, aGateCount, 'A collector is unaffected by B writes');
  assert.equal(snapA2.events.some((event) => event.recordId === passedB.recordId), false);
  assert.equal(snapA2.events.some((event) => event.opKey === bOpKey), false);
  assert.equal(JSON.stringify(snapA2.events).includes(passedB.recordId), false);
});

test('X-07 wiring: recall candidates, mode, callback admit/drop and DNM filter come from real projection/recall', async (t) => {
  const { handle, scope, repo } = makeWorld(t);
  const seeded = seedRecord(handle, scope);
  const record = repo.getRecord(seeded.recordId);
  assert.ok(record);

  const projected = await handle.internal.projectForStep({
    ...scope,
    query: '渡鸦',
    mode: 'companion',
    turnId: 'telemetry-turn-1',
    projection: { turnId: 'telemetry-turn-1', sections: [], context: [] },
  });
  assert.equal(projected.ok, true, JSON.stringify(projected));
  assert.ok(projected.clues.length >= 1);
  assert.ok(projected.shownRecordIds.includes(seeded.recordId));

  let snap = handle.internal.metrics({ ...scope });
  assert.ok(snap.summary.recall.candidates >= 1);
  assert.ok(snap.summary.recall.distinctRecords >= 1);
  assert.ok(snap.summary.modeRoutes.companion >= 1);
  assert.ok(snap.counts.recall_candidate >= 1);
  assert.ok(snap.counts.mode_route >= 1);

  const admittedTurn = await handle.internal.projectForStep({
    ...scope,
    query: 'zzzz-no-such-cue',
    mode: 'companion',
    turnId: 'telemetry-turn-2',
    projection: { turnId: 'telemetry-turn-2', sections: [], context: [] },
    callbacks: [{ record, matchedWhy: 'telemetry fixture callback' }],
  });
  assert.equal(admittedTurn.ok, true);
  assert.ok(admittedTurn.clues.some((clue) => clue.kind === 'callback'));

  const droppedTurn = await handle.internal.projectForStep({
    ...scope,
    query: 'zzzz-no-such-cue',
    mode: 'task',
    turnId: 'telemetry-turn-3',
    projection: { turnId: 'telemetry-turn-3', sections: [], context: [] },
    callbacks: [{ record, matchedWhy: 'telemetry fixture callback' }],
  });
  assert.equal(droppedTurn.ok, true);
  assert.equal(droppedTurn.clues.filter((clue) => clue.kind === 'callback').length, 0);

  snap = handle.internal.metrics({ ...scope });
  assert.ok(snap.summary.callbacks.admitted >= 1);
  assert.ok(snap.summary.callbacks.dropped >= 1);
  assert.ok(snap.summary.modeRoutes.task >= 1);

  const added = handle.internal.control.addDoNotMention({
    ...scope,
    opKey: 'telemetry-dnm-1',
    scope: OWNER_DESK,
    target: { kind: 'term', ref: '渡鸦' },
    source: 'owner',
  });
  assert.equal(added.ok, true, JSON.stringify(added));
  const beforeDnm = snap.summary.dnm.filtered;
  const filtered = handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.equal(filtered.ok, true);
  assert.equal(filtered.hits.length, 0);
  snap = handle.internal.metrics({ ...scope });
  assert.ok(snap.summary.dnm.filtered > beforeDnm);
  assert.ok(snap.events.some((event) => event.metric === 'dnm_filtered' && event.recordId === seeded.recordId));
});

test('X-07 wiring: real decay, touch, encounter and contradiction operations emit events', async (t) => {
  const { handle, scope, repo, clock } = makeWorld(t);
  const seeded = seedRecord(handle, scope);
  const recordId = seeded.recordId;

  clock.now = isoAfterDays(15);
  const decay = handle.internal.maintenance.runDecay({ ...scope, now: clock.now });
  assert.equal(decay.ok, true, JSON.stringify(decay));
  assert.ok(decay.cooled.includes(recordId));
  let snap = handle.internal.metrics({ ...scope });
  assert.ok(snap.summary.decay.cooled >= 1);
  assert.ok(snap.events.some((event) => event.metric === 'decay_transition'
    && event.recordId === recordId && event.toState === 'cooling'));

  const touch = handle.internal.curiosity_touch({
    ...scope,
    recordId,
    via: 'self_recall',
    success: true,
    sourceRef: 'telemetry-turn-touch',
    attemptId: 'telemetry-touch-1',
  });
  assert.equal(touch.ok, true, JSON.stringify(touch));
  assert.equal(touch.applied, true);
  assert.equal(touch.curiosityState, 'fresh');
  snap = handle.internal.metrics({ ...scope });
  assert.ok(snap.summary.touch.applied >= 1);
  assert.ok(snap.summary.touch.byAttestation.self_report >= 1);
  assert.ok(snap.summary.touch.byVia.self_recall >= 1);
  assert.ok(snap.summary.touch.revives >= 1);
  assert.ok(snap.events.some((event) => event.metric === 'touch_applied'
    && event.recordId === recordId && event.fromState === 'cooling' && event.toState === 'fresh'));

  const noticed = handle.internal.record_encounter({
    ...scope,
    opKey: 'telemetry-encounter-1',
    sourceKind: 'world_look',
    sourceRef: 'world:look:telemetry-1',
    observedCue: '窗台上落了一根渡鸦羽毛，木框上有刻痕。',
  });
  assert.equal(noticed.ok, true, JSON.stringify(noticed));
  const sparked = handle.internal.encounter.spark({
    ...scope,
    opKey: 'telemetry-encounter-spark-1',
    encounterId: noticed.encounterId,
    curious: true,
    herWords: '这根羽毛为什么在光下泛蓝？我想知道。',
    whyNow: '看到窗外那根羽毛',
    gap: { known: ['羽毛是黑色的'], missing: '蓝光从哪来', guesses: [] },
  });
  assert.equal(sparked.ok, true, JSON.stringify(sparked));
  snap = handle.internal.metrics({ ...scope });
  assert.ok(snap.counts.encounter_noticed >= 1);
  assert.ok(snap.summary.encounter.spark.sparked >= 1);
  assert.ok(snap.events.some((event) => event.metric === 'encounter_outcome'
    && event.encounterId === noticed.encounterId && event.outcome === 'sparked'));

  const opened2 = writeOpen(handle, scope);
  const conflict = writeAppraise(handle, scope, opened2.questionId, {
    conflictsWith: [recordId],
    candidate: { kind: 'semantic', gist: '新实验说渡鸦只能记住几个月的脸。' },
  });
  assert.equal(conflict.ok, true, JSON.stringify(conflict));
  assert.ok(conflict.contradictionId);
  snap = handle.internal.metrics({ ...scope });
  assert.ok(snap.summary.contradictions.opened >= 1);
  assert.ok(snap.events.some((event) => event.metric === 'contradiction_open'
    && event.contradictionId === conflict.contradictionId));

  const resolved = handle.internal.contradiction.resolve({
    ...scope,
    opKey: 'telemetry-contradiction-resolve-1',
    contradictionId: conflict.contradictionId,
    resolution: 'superseded',
    winnerRecordId: conflict.recordId,
  });
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  snap = handle.internal.metrics({ ...scope });
  assert.ok(snap.summary.contradictions.closed >= 1);
  assert.ok(snap.events.some((event) => event.metric === 'contradiction_close'
    && event.contradictionId === conflict.contradictionId));
  assert.equal(snap.counters.invalid, 0, 'all real-wiring events pass validation');

  const summary = summarizeTelemetry(snap.events);
  assert.equal(summary.writeGate.denominator >= 1, true);
});

test('X-07 wiring: record_understanding emits callback_said with the followed hit outcome (no prose)', (t) => {
  const { handle, scope, repo } = makeWorld(t);
  const seeded = seedRecord(handle, scope);
  insertExtraRecord(repo, 'rec_telemetry_assoc_target', '蜜蜂能认路，还会跳八字舞。');
  insertExtraEdge(repo, 'edge_telemetry_assoc_1', seeded.recordId, 'rec_telemetry_assoc_target');
  assert.equal(handle.internal.maintenance.runIndex({ ...scope }).ok, true);

  const assoc = handle.internal.associate({
    ...scope, opKey: 'telemetry-cb-assoc-1', cue: '渡鸦 人脸',
  });
  assert.equal(assoc.ok, true, JSON.stringify(assoc));
  assert.ok(assoc.candidates.length >= 1);
  const candidate = assoc.candidates[0];
  const request = {
    ...scope,
    opKey: 'telemetry-cb-ru-1',
    candidateId: candidate.id,
    herWords: '这条让我想到蜜蜂，想接着查。',
    uncertainty: '只是联想。',
    sourceIds: [seeded.recordId],
    claims: [],
    followed: true,
  };
  const understood = handle.internal.recordUnderstanding(request);
  assert.equal(understood.ok, true, JSON.stringify(understood));
  assert.equal(understood.status, 'followed');

  let snap = handle.internal.metrics({ ...scope });
  assert.equal(snap.summary.callbacks.said, 1);
  assert.equal(snap.summary.callbacks.evaluated, 1);
  assert.equal(snap.summary.callbacks.hits, 1);
  assert.equal(snap.summary.callbacks.hitRate, 1);
  const saidEvent = snap.events.find((event) => event.metric === 'callback_said');
  assert.ok(saidEvent);
  assert.equal(saidEvent.callbackId, candidate.id);
  assert.equal(saidEvent.hit, true);
  assert.equal(JSON.stringify(snap.events).includes('蜜蜂，想接着查'), false);

  const replay = handle.internal.recordUnderstanding(request);
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  snap = handle.internal.metrics({ ...scope });
  assert.equal(snap.summary.callbacks.said, 1, 'record_understanding replay does not double-count');
  assert.equal(snap.counters.invalid, 0);
});

test('X-07 wiring: snapshot readouts, deletion residual and tool share come from real state', async (t) => {
  const { handle, scope, repo, clock } = makeWorld(t);
  const seeded = seedRecord(handle, scope);
  const anchor = handle.write({
    ...scope,
    action: 'record_anchor',
    request: {
      opKey: 'telemetry-anchor-readout-1',
      anchorKind: 'preference',
      gist: '约定：每周日整理书架。',
      anchorSourceRef: 'owner-msg:telemetry-anchor-readout',
      ownerConfirmed: true,
      reviewAt: isoAfterDays(2),
    },
  });
  assert.equal(anchor.ok, true, JSON.stringify(anchor));
  clock.now = isoAfterDays(3);
  assert.equal(handle.internal.maintenance.runIndex({ ...scope }).ok, true);

  let snap = handle.internal.metrics({ ...scope });
  assert.ok(snap.readouts);
  assert.ok(snap.readouts.provenanceCoverage.denominator >= 2);
  assert.ok(snap.readouts.provenanceCoverage.numerator >= 1);
  assert.equal(snap.readouts.anchorStats.total, 1);
  assert.equal(snap.readouts.anchorStats.byKind.preference, 1);
  assert.equal(snap.readouts.anchorStats.due, 1);
  assert.equal(typeof snap.readouts.index.index_lag, 'number');
  assert.equal(typeof snap.readouts.index.index_retry, 'number');
  assert.equal(JSON.stringify(snap.readouts).includes('每周日整理书架'), false);

  const forgot = handle.internal.control.deleteRecord({
    ...scope, opKey: 'telemetry-forget-readout-1', recordId: seeded.recordId,
  });
  assert.equal(forgot.ok, true, JSON.stringify(forgot));
  snap = handle.internal.metrics({ ...scope });
  assert.ok(snap.counts.forget_cleanup >= 1);
  assert.ok(snap.summary.deletionResidual.cases >= 1);
  assert.ok(snap.events.some((event) => event.metric === 'forget_cleanup'
    && event.recordId === seeded.recordId && event.count === forgot.deletion_residual));
  assert.equal(JSON.stringify(snap.events).includes('渡鸦能记住'), false);

  const eligible = await handle.recall({
    ...scope,
    query: '渡鸦',
    topK: 5,
    turnId: 'telemetry-tool-turn-1',
    selfInitiated: true,
    userRequested: false,
  });
  assert.equal(eligible.ok, true);
  const excluded = await handle.recall({
    ...scope,
    query: '渡鸦',
    topK: 5,
    turnId: 'telemetry-tool-turn-2',
    selfInitiated: false,
  });
  assert.equal(excluded.ok, true);
  snap = handle.internal.metrics({ ...scope });
  assert.ok(snap.summary.toolShare);
  assert.equal(snap.summary.toolShare.total, 1);
  assert.equal(snap.summary.toolShare[eligible.mode], 1);
  assert.equal(snap.summary.modeRoutes[eligible.mode] >= 2, true);
  assert.equal(snap.counters.invalid, 0);
});
