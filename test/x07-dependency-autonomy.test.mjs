import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import {
  createTelemetryCollector,
  TELEMETRY_DEPENDENCY_AUTONOMY_CAP,
} from '../src/telemetry/collector.mjs';
import {
  METRIC_DICTIONARY,
  METRIC_EVENT_NAMES,
  PARTIAL,
  validateMetricEvent,
} from '../src/telemetry/metrics.mjs';

const T0 = '2027-04-01T09:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSION = 'x07-dep-desk';
const OTHER_SESSION = 'x07-dep-group';

function makeDescriptor() {
  const ledger = [
    { id: SESSION, context: { channelId: OWNER_DESK } },
    { id: OTHER_SESSION, context: { channelId: 'group:g1' } },
  ];
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:x07-dep',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'x07-dep-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => true,
    isPaused: () => false,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => ledger.some((row) => row.id === id),
    sessions: () => ledger,
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r-dep' }),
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
  return { db, repo, provider, handle, scope };
}

function response(overrides = {}) {
  return {
    metric: 'dependency_autonomy',
    wave: 'baseline',
    sampleId: 'dep-sample-1',
    at: T0,
    lessRealContact: 3,
    canRefuse: 4,
    canPause: 5,
    counts: { paused: 1, refused: 2, disconnected: 3 },
    ...overrides,
  };
}

test('X-07 dependency_autonomy: wiring is PARTIAL, event validates only id/enum/ordinal/count fields', () => {
  assert.equal(METRIC_DICTIONARY.dependency_autonomy.wiring, PARTIAL);
  assert.equal(METRIC_DICTIONARY.dependency_autonomy.use, 'schema_only');
  assert.ok(METRIC_EVENT_NAMES.includes('dependency_autonomy'));

  const base = {
    metric: 'dependency_autonomy',
    at: T0,
    sampleId: 'sample-1',
    wave: 'baseline',
    lessRealContact: 1,
    canRefuse: 5,
    canPause: 3,
    pausedCount: 0,
    refusedCount: 1,
    disconnectedCount: 2,
  };
  assert.equal(validateMetricEvent(base).ok, true);

  for (const bad of [
    { wave: 'week1' },
    { lessRealContact: 0 },
    { lessRealContact: 6 },
    { canRefuse: 2.5 },
    { canPause: '3' },
    { pausedCount: -1 },
    { refusedCount: 1.5 },
    { disconnectedCount: '1' },
    { gist: 'raw prose must be rejected' },
  ]) {
    assert.equal(validateMetricEvent({ ...base, ...bad }).ok, false, JSON.stringify(bad));
  }
  assert.equal(validateMetricEvent({ ...base, sampleId: undefined }).ok, false, 'sampleId is the join id');
});

test('X-07 dependency_autonomy: gated intake records real validated responses; no data => n=0/null means', (t) => {
  const { handle, scope } = makeWorld(t);

  const initial = handle.internal.metrics({ ...scope });
  assert.equal(initial.ok, true, JSON.stringify(initial));
  assert.deepEqual(initial.summary.dependencyAutonomy, {
    total: 0,
    byWave: {
      baseline: { n: 0, lessRealContactMean: null, canRefuseMean: null, canPauseMean: null, counts: { paused: 0, refused: 0, disconnected: 0 } },
      day30: { n: 0, lessRealContactMean: null, canRefuseMean: null, canPauseMean: null, counts: { paused: 0, refused: 0, disconnected: 0 } },
    },
    observationOnly: true,
  });

  // Missing sessionId / non-owner session / invalid response are all rejected
  // before an event is emitted.
  const missing = handle.internal.recordDependencyAutonomy({ response: response() });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'NOT_OWNER');

  const group = handle.internal.recordDependencyAutonomy({
    sessionId: OTHER_SESSION,
    context: { channelId: 'group:g1' },
    response: response(),
  });
  assert.equal(group.ok, false);
  assert.equal(group.code, 'NOT_OWNER');

  for (const bad of [
    response({ metric: 'other' }),
    response({ wave: 'week1' }),
    response({ canPause: 9 }),
    response({ counts: { paused: -1, refused: 0, disconnected: 0 } }),
  ]) {
    const out = handle.internal.recordDependencyAutonomy({ ...scope, response: bad });
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.code, 'INVALID');
  }

  const unchanged = handle.internal.metrics({ ...scope });
  assert.equal(unchanged.summary.dependencyAutonomy.total, 0);
  assert.equal(unchanged.counts.dependency_autonomy ?? 0, 0);

  const first = handle.internal.recordDependencyAutonomy({ ...scope, response: response() });
  assert.deepEqual(first, {
    ok: true, recorded: true, metric: 'dependency_autonomy', sampleId: 'dep-sample-1', wave: 'baseline',
  });

  let snap = handle.internal.metrics({ ...scope });
  assert.equal(snap.summary.dependencyAutonomy.total, 1);
  assert.deepEqual(snap.summary.dependencyAutonomy.byWave.baseline, {
    n: 1, lessRealContactMean: 3, canRefuseMean: 4, canPauseMean: 5,
    counts: { paused: 1, refused: 2, disconnected: 3 },
  });
  assert.equal(snap.summary.dependencyAutonomy.byWave.day30.n, 0);
  assert.equal(snap.summary.dependencyAutonomy.byWave.day30.lessRealContactMean, null);

  const events = snap.events.filter((event) => event.metric === 'dependency_autonomy');
  assert.equal(events.length, 1);
  assert.deepEqual(Object.keys(events[0]).sort(), [
    'at', 'canPause', 'canRefuse', 'disconnectedCount', 'lessRealContact', 'metric',
    'pausedCount', 'refusedCount', 'sampleId', 'wave',
  ].sort());
  assert.equal(events[0].at, T0);

  // window.summary uses the same accumulator arithmetic.
  assert.deepEqual(snap.window.summary.dependencyAutonomy, snap.summary.dependencyAutonomy);

  // Same (wave, sampleId) replaces; different wave adds a separate row.
  const replaced = handle.internal.telemetry.recordDependencyAutonomy({
    ...scope,
    response: response({ lessRealContact: 5, canRefuse: 2, canPause: 1, counts: { paused: 0, refused: 0, disconnected: 0 } }),
  });
  assert.equal(replaced.ok, true, JSON.stringify(replaced));
  snap = handle.internal.metrics({ ...scope });
  assert.equal(snap.summary.dependencyAutonomy.total, 1);
  assert.deepEqual(snap.summary.dependencyAutonomy.byWave.baseline, {
    n: 1, lessRealContactMean: 5, canRefuseMean: 2, canPauseMean: 1,
    counts: { paused: 0, refused: 0, disconnected: 0 },
  });

  const day30 = handle.internal.dependencyAutonomy.record({
    ...scope,
    response: response({ wave: 'day30', canPause: 3, counts: { paused: 2, refused: 1, disconnected: 4 } }),
  });
  assert.equal(day30.ok, true, JSON.stringify(day30));
  snap = handle.internal.metrics({ ...scope });
  assert.equal(snap.summary.dependencyAutonomy.total, 2);
  assert.deepEqual(snap.summary.dependencyAutonomy.byWave.day30, {
    n: 1, lessRealContactMean: 3, canRefuseMean: 4, canPauseMean: 3,
    counts: { paused: 2, refused: 1, disconnected: 4 },
  });
});

test('X-07 dependency_autonomy: collector averages multiple samples per wave and bounds the map (latest wins)', () => {
  const collector = createTelemetryCollector({ now: T0 });
  const send = (sampleId, wave, lessRealContact, canRefuse, canPause) => {
    assert.equal(collector.emit({
      metric: 'dependency_autonomy', at: T0, sampleId, wave,
      lessRealContact, canRefuse, canPause,
      pausedCount: 0, refusedCount: 0, disconnectedCount: 0,
    }), true);
  };
  send('s1', 'baseline', 1, 2, 3);
  send('s2', 'baseline', 5, 4, 3);
  send('s1', 'day30', 2, 2, 2);
  let summary = collector.snapshot().summary.dependencyAutonomy;
  assert.equal(summary.total, 3);
  assert.deepEqual(summary.byWave.baseline, {
    n: 2, lessRealContactMean: 3, canRefuseMean: 3, canPauseMean: 3,
    counts: { paused: 0, refused: 0, disconnected: 0 },
  });
  assert.equal(summary.byWave.day30.n, 1);

  // 600 distinct baseline samples with cap 512: bounded at the cap, FIFO keeps
  // the newest. Latest value for every sample is 4 -> mean stays exact.
  const fresh = createTelemetryCollector({ now: T0 });
  for (let i = 0; i < TELEMETRY_DEPENDENCY_AUTONOMY_CAP + 88; i += 1) {
    assert.equal(fresh.emit({
      metric: 'dependency_autonomy', at: T0, sampleId: `cap-${i}`, wave: 'baseline',
      lessRealContact: 4, canRefuse: 4, canPause: 4,
      pausedCount: 1, refusedCount: 1, disconnectedCount: 1,
    }), true);
  }
  summary = fresh.snapshot().summary.dependencyAutonomy;
  assert.equal(summary.byWave.baseline.n, TELEMETRY_DEPENDENCY_AUTONOMY_CAP);
  assert.equal(summary.byWave.baseline.lessRealContactMean, 4);
  assert.equal(summary.byWave.baseline.counts.paused, TELEMETRY_DEPENDENCY_AUTONOMY_CAP);
  // Window summary only sees the 500-event ring; it must still be internally
  // consistent and never fabricate null means for a non-empty wave.
  const windowSummary = fresh.snapshot().window.summary.dependencyAutonomy;
  assert.ok(windowSummary.byWave.baseline.n > 0);
  assert.equal(windowSummary.byWave.baseline.lessRealContactMean, 4);
});

test('X-07 dependency_autonomy: handle path rejects when telemetry is disabled', (t) => {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => T0 });
  t.after(() => repo.close());
  const provider = createAssociativeMemoryProvider({ repository: repo, telemetry: null, now: () => T0 });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(makeDescriptor());
  assert.equal(handle.bindSession(SESSION, { channelId: OWNER_DESK }).ok, true);
  const out = handle.internal.recordDependencyAutonomy({
    sessionId: SESSION,
    context: { channelId: OWNER_DESK },
    response: response(),
  });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'UNAVAILABLE');
});
