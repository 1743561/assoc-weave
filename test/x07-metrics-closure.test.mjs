import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import {
  createTelemetryCollector,
  summarizeTelemetry,
  TELEMETRY_ENCOUNTER_DISTRACTION_CAP,
} from '../src/telemetry/collector.mjs';
import {
  METRIC_DICTIONARY,
  METRIC_EVENT_NAMES,
  NOT_WIRED,
  PARTIAL,
  validateMetricEvent,
} from '../src/telemetry/metrics.mjs';

const T0 = '2027-04-01T09:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSION = 'x07-closure-desk';
const OTHER_SESSION = 'x07-closure-group';
const HER_WORDS = '渡鸦真的记得住人脸吗？我想知道能记多久。';
const GIST = '渡鸦能记住人脸，实验记录持续数年';

function makeDescriptor() {
  const ledger = [
    { id: SESSION, context: { channelId: OWNER_DESK } },
    { id: OTHER_SESSION, context: { channelId: 'group:g1' } },
  ];
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:x07-closure',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'x07-closure-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => true,
    isPaused: () => false,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => ledger.some((row) => row.id === id),
    sessions: () => ledger,
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r-x07' }),
    transferStatus: () => null,
    sessionContext: () => ({ channelId: OWNER_DESK }),
    beforeMemoryStep: () => ({ channelId: OWNER_DESK }),
    contextForStep: (payload) => ({ channelId: OWNER_DESK, projection: payload?.projection ?? null }),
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
  const handle = provider.registerConsumer(makeDescriptor());
  const bound = handle.bindSession(SESSION, { channelId: OWNER_DESK });
  assert.equal(bound.ok, true, JSON.stringify(bound));
  const scope = { sessionId: SESSION, context: { channelId: OWNER_DESK } };
  return { db, repo, provider, handle, scope, clock };
}

let seq = 0;

function seedRecord(handle, scope) {
  const opened = handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: `x07-open-${++seq}`,
      herWords: HER_WORDS,
      whyInteresting: '想知道渡鸦记忆',
      gap: { known: ['会认人'], missing: '能记多久', guesses: [] },
      whyNow: 'X-07 closure test',
    },
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const appraised = handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: {
      opKey: `x07-appraise-${++seq}`,
      questionId: opened.questionId,
      herWords: '原来能记好几年',
      curious: true,
      decision: 'commit',
      resolved: false,
      candidate: { kind: 'semantic', gist: GIST },
    },
  });
  assert.equal(appraised.ok, true, JSON.stringify(appraised));
  return appraised.recordId;
}

function recordEncounter(handle, scope, n) {
  const out = handle.internal.record_encounter({
    ...scope,
    opKey: `x07-encounter-${n}`,
    sourceKind: 'world_look',
    sourceRef: `world:look:x07-${n}`,
    observedCue: `窗台上落了一根羽毛 (${n})`,
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  return out.encounterId;
}

test('X-07 closure: dictionary wiring — encounter_distraction_rate and touch_side_effects now PARTIAL; dependency_autonomy is wired PARTIAL but still schema-only use', () => {
  assert.equal(METRIC_DICTIONARY.encounter_distraction_rate.wiring, PARTIAL);
  assert.equal(METRIC_DICTIONARY.encounter_distraction_rate.use, 'observation');
  assert.equal(METRIC_DICTIONARY.touch_side_effects.wiring, PARTIAL);
  assert.equal(METRIC_DICTIONARY.touch_side_effects.use, 'hard');
  assert.equal(METRIC_DICTIONARY.dependency_autonomy.wiring, PARTIAL);
  assert.equal(METRIC_DICTIONARY.dependency_autonomy.use, 'schema_only');
  assert.ok(METRIC_EVENT_NAMES.includes('encounter_distraction'));
  assert.ok(METRIC_EVENT_NAMES.includes('touch_side_effects_check'));
  assert.ok(METRIC_EVENT_NAMES.includes('dependency_autonomy'));
  // New events validate with only id/enum/number fields.
  assert.equal(validateMetricEvent({
    metric: 'encounter_distraction', at: T0, encounterId: 'enc-1', distracted: true,
  }).ok, true);
  assert.equal(validateMetricEvent({
    metric: 'touch_side_effects_check', at: T0, checkId: 'chk-1', outcome: 'ok', count: 0, value: 3,
  }).ok, true);
  assert.equal(validateMetricEvent({
    metric: 'touch_side_effects_check', at: T0, outcome: 'ok', count: 0,
  }).ok, false, 'no join id must be rejected');
  assert.equal(validateMetricEvent({
    metric: 'encounter_distraction', at: T0, encounterId: 'enc-1', distracted: true, gist: 'prose',
  }).ok, false, 'prose field must be rejected');
});

test('X-07 closure: encounter_distraction_rate gets gated owner labels from real encounters; latest label wins; owner:desk only', (t) => {
  const { handle, scope } = makeWorld(t);
  const enc1 = recordEncounter(handle, scope, 1);
  const enc2 = recordEncounter(handle, scope, 2);

  let snap = handle.internal.metrics({ ...scope });
  assert.deepEqual(snap.summary.encounter.distraction, { observed: 0, distracted: 0, rate: null });
  assert.equal(snap.summary.encounter.spark.noticed, 2);

  const first = handle.internal.encounter.markDistraction({ ...scope, encounterId: enc1, distracted: true });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.distracted, true);
  assert.equal(first.state, 'noticed');
  snap = handle.internal.metrics({ ...scope });
  assert.deepEqual(snap.summary.encounter.distraction, { observed: 1, distracted: 1, rate: 1 });

  const second = handle.internal.encounter.mark_distraction({ ...scope, encounterId: enc2, distracted: false });
  assert.equal(second.ok, true, JSON.stringify(second));
  snap = handle.internal.metrics({ ...scope });
  assert.equal(snap.summary.encounter.distraction.observed, 2);
  assert.equal(snap.summary.encounter.distraction.distracted, 1);
  assert.equal(snap.summary.encounter.distraction.rate, 0.5);

  // Re-labeling the same encounter replaces the boolean (no double count).
  const relabel = handle.internal.encounter.distraction({ ...scope, encounterId: enc1, distracted: false });
  assert.equal(relabel.ok, true);
  snap = handle.internal.metrics({ ...scope });
  assert.deepEqual(snap.summary.encounter.distraction, { observed: 2, distracted: 0, rate: 0 });
  const events = snap.events.filter((e) => e.metric === 'encounter_distraction');
  assert.equal(events.length, 3);
  assert.ok(events.every((e) => typeof e.distracted === 'boolean' && e.encounterId));
  assert.equal(events.some((e) => ['gist', 'herWords', 'observedCue'].some((k) => k in e)), false);
  assert.equal(snap.counters.invalid, 0);

  // Gate + validation failures never emit.
  const before = snap.events.length;
  const wrongSession = handle.internal.encounter.markDistraction({
    sessionId: OTHER_SESSION, context: { channelId: 'group:g1' }, encounterId: enc1, distracted: true,
  });
  assert.equal(wrongSession.ok, false);
  assert.equal(wrongSession.code, 'NOT_OWNER');
  const spoofed = handle.internal.encounter.markDistraction({
    sessionId: OTHER_SESSION, context: { channelId: OWNER_DESK }, encounterId: enc1, distracted: true,
  });
  assert.equal(spoofed.ok, false);
  assert.equal(spoofed.code, 'NOT_OWNER');
  assert.equal(handle.internal.encounter.markDistraction({ ...scope, encounterId: enc1, distracted: 'yes' }).code, 'INVALID');
  assert.equal(handle.internal.encounter.markDistraction({ ...scope, encounterId: 'no-such-encounter', distracted: true }).code, 'INVALID');
  assert.equal(handle.internal.encounter.markDistraction('nope').ok, false);
  snap = handle.internal.metrics({ ...scope });
  assert.equal(snap.events.length, before, 'rejected labels emit nothing');

  // Persisted telemetry stays per-owner; labels are in-memory only (window summary recomputes from events).
  const windowed = summarizeTelemetry(snap.events);
  assert.equal(windowed.encounter.distraction.observed >= 2, true);
});

test('X-07 closure: encounter distraction labels are bounded in memory and survive only the latest per encounterId', () => {
  const collector = createTelemetryCollector({ now: () => T0, maxEvents: 50 });
  const cap = TELEMETRY_ENCOUNTER_DISTRACTION_CAP;
  assert.ok(cap > 0 && cap < 600);
  for (let i = 0; i < 600; i += 1) {
    // Duplicate label for the first encounter must not create a second count.
    if (i === 1) collector.emit({ metric: 'encounter_distraction', encounterId: 'enc-0', distracted: true });
    collector.emit({ metric: 'encounter_distraction', encounterId: `enc-${i}`, distracted: i === 599 });
  }
  const snap = collector.snapshot();
  assert.equal(snap.summary.encounter.distraction.observed, cap);
  assert.equal(snap.summary.encounter.distraction.distracted, 1);
  assert.equal(snap.summary.encounter.distraction.rate, 1 / cap);
  assert.equal(snap.counters.invalid, 0);
});

test('X-07 closure: touch_side_effects_check runs on every real projectForStep and reports zero side effects', async (t) => {
  const { handle, scope, repo } = makeWorld(t);
  const recordId = seedRecord(handle, scope);
  const before = repo.getRecord(recordId);
  assert.ok(before);

  for (let i = 1; i <= 3; i += 1) {
    const projected = await handle.internal.projectForStep({
      ...scope,
      query: '渡鸦',
      mode: 'companion',
      turnId: `x07-turn-${i}`,
      projection: { turnId: `x07-turn-${i}`, sections: [], context: [] },
    });
    assert.equal(projected.ok, true, JSON.stringify(projected));
  }

  const snap = handle.internal.metrics({ ...scope });
  const checks = snap.events.filter((e) => e.metric === 'touch_side_effects_check');
  assert.equal(checks.length, 3);
  for (const check of checks) {
    assert.equal(check.outcome, 'ok');
    assert.equal(check.count, 0);
    assert.ok(check.value >= 1, 'must report checked records');
    assert.match(check.checkId, /^x07-turn-[123]$/);
    assert.equal('herWords' in check, false);
    assert.equal('gist' in check, false);
  }
  assert.equal(snap.summary.touch.sideEffects.checks, 3);
  assert.equal(snap.summary.touch.sideEffects.zero, 3);
  assert.equal(snap.summary.touch.sideEffects.nonzero, 0);
  assert.equal(snap.summary.touch.sideEffects.changedTotal, 0);
  assert.equal(snap.summary.touch.sideEffects.allZero, true);
  assert.equal(snap.counters.invalid, 0);

  const after = repo.getRecord(recordId);
  for (const field of ['lastTouchedAt', 'touchCount', 'curiosityState', 'touchKinds']) {
    assert.deepEqual(after[field], before[field], `${field} must not change from projection`);
  }
});

test('X-07 closure: touch_side_effects_check aggregate distinguishes violated checks and rejects malformed events', () => {
  const collector = createTelemetryCollector({ now: () => T0 });
  assert.equal(collector.emit({
    metric: 'touch_side_effects_check', checkId: 'chk-1', outcome: 'ok', count: 0, value: 4,
  }), true);
  assert.equal(collector.emit({
    metric: 'touch_side_effects_check', checkId: 'chk-2', outcome: 'failed', count: 2, value: 4,
  }), true);
  assert.equal(collector.emit({
    metric: 'touch_side_effects_check', checkId: 'chk-3', outcome: 'failed', count: -1, value: 4,
  }), false, 'negative count must not poison the aggregate');
  assert.equal(collector.emit({
    metric: 'touch_side_effects_check', outcome: 'ok', count: 0, value: 4,
  }), false, 'missing join id rejected');
  const snap = collector.snapshot();
  assert.equal(snap.counters.invalid, 2);
  assert.equal(snap.counters.accepted, 2);
  assert.equal(snap.summary.touch.sideEffects.checks, 2);
  assert.equal(snap.summary.touch.sideEffects.zero, 1);
  assert.equal(snap.summary.touch.sideEffects.nonzero, 1);
  assert.equal(snap.summary.touch.sideEffects.changedTotal, 2);
  assert.equal(snap.summary.touch.sideEffects.maxChanged, 2);
  assert.equal(snap.summary.touch.sideEffects.allZero, false);
});
