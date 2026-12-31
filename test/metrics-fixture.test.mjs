import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { newCuriosityRecord } from '../src/core/lifecycle.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import {
  METRIC_DICTIONARY,
  METRIC_NAMES,
  NOT_WIRED,
  PARTIAL,
  validateMetricEvent,
  rate,
  writeGatePassRate,
  recallSuccess,
  callbackFunnel,
  encounterMetrics,
  modeMisrouteRate,
  dormantReviveRates,
  contradictionAges,
  provenanceCoverage,
  deletionResidualSummary,
  touchSideEffects,
  touchAttestation,
  anchorStats,
  toolShare,
} from '../src/telemetry/metrics.mjs';

const AT = '2026-12-27T00:00:00.000Z';
const INJ_T0 = '2027-02-01T00:00:00.000Z';
const INJ_OLD = '2026-11-01T00:00:00.000Z';
const INJ_SESSION = 'metrics-desk-1';
const INJ_OWNER_DESK = 'owner:desk';

function addInjectionRecord(repo, id, overrides = {}) {
  const record = newCuriosityRecord({
    id,
    now: INJ_T0,
    gist: '渡鸦能记住人脸，实验记录持续数年',
    herWords: '原来能记好几年，不过实验只有 12 只鸟',
    ...overrides,
  });
  delete record.evidenceIds;
  return repo.insertRecord(record);
}

function touchFieldSnapshot(records) {
  return records.map((record) => ({
    recordId: record.id,
    lastTouchedAt: record.lastTouchedAt,
    touchCount: record.touchCount,
    curiosityState: record.curiosityState,
    touchKinds: record.touchKinds,
  }));
}

function makeInjectionWiring(t) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => INJ_T0 });
  t.after(() => repo.close());
  const provider = createAssociativeMemoryProvider({ repository: repo, now: () => INJ_T0 });
  t.after(() => provider.close());
  const flags = { enabled: true, paused: false };
  const ledger = [{ id: INJ_SESSION, context: { channelId: INJ_OWNER_DESK } }];
  const descriptor = {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:metrics-wiring',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'metrics-wired-owner-id',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => flags.enabled,
    isPaused: () => flags.paused,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => id === INJ_SESSION,
    sessions: () => ledger,
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r-metrics' }),
    transferStatus: () => null,
    sessionContext: () => ({ channelId: INJ_OWNER_DESK }),
    beforeMemoryStep: () => ({ channelId: INJ_OWNER_DESK }),
    contextForStep: (payload) => ({
      channelId: INJ_OWNER_DESK,
      projection: payload?.projection ?? null,
    }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
  const handle = provider.registerConsumer(descriptor);
  const bound = handle.bindSession(INJ_SESSION, { channelId: INJ_OWNER_DESK });
  assert.equal(bound.ok, true);
  return { repo, handle };
}

test('metrics dictionary: required names exist; only two zero-invariants are hard acceptance', () => {
  const required = [
    'write_gate_pass_rate', 'recall_success', 'callback_hit', 'callback_said',
    'callback_dropped', 'encounter_spark_rate', 'encounter_distraction_rate',
    'mode_misroute', 'dormant_revive', 'contradiction_age', 'provenance_coverage',
    'deletion_residual', 'index_lag', 'index_retry', 'touch_side_effects',
    'touch_attestation', 'anchor_stats', 'dependency_autonomy', 'tool_share',
  ];
  assert.deepEqual([...required].sort(), [...METRIC_NAMES].sort());
  for (const name of required) {
    const entry = METRIC_DICTIONARY[name];
    assert.ok(entry, `${name} must be in the dictionary metadata`);
    assert.equal(typeof entry.unit, 'string');
    assert.ok(entry.window.length > 0);
    assert.ok(entry.judge.length > 0);
    assert.ok(
      entry.wiring === NOT_WIRED || entry.wiring === PARTIAL,
      `${name} must declare its wiring state`,
    );
  }
  assert.deepEqual(
    METRIC_NAMES.filter((name) => METRIC_DICTIONARY[name].use === 'hard').sort(),
    ['deletion_residual', 'touch_side_effects'],
  );
  for (const name of required) {
    if (name === 'deletion_residual' || name === 'touch_side_effects') continue;
    assert.notEqual(METRIC_DICTIONARY[name].use, 'hard', `${name} must not be hard acceptance`);
  }
  for (const observationOnly of [
    'write_gate_pass_rate', 'recall_success', 'callback_hit', 'callback_said',
    'callback_dropped', 'encounter_spark_rate', 'encounter_distraction_rate',
    'mode_misroute', 'dormant_revive', 'contradiction_age', 'provenance_coverage',
    'index_lag', 'index_retry', 'touch_attestation', 'anchor_stats', 'tool_share',
  ]) {
    assert.equal(METRIC_DICTIONARY[observationOnly].use, 'observation');
  }
  assert.equal(METRIC_DICTIONARY.dependency_autonomy.use, 'schema_only');
  assert.equal(NOT_WIRED, 'NOT_WIRED');
  assert.deepEqual(
    METRIC_NAMES.filter((name) => METRIC_DICTIONARY[name].wiring === PARTIAL).sort(),
    [
      'anchor_stats', 'callback_dropped', 'callback_hit', 'callback_said',
      'contradiction_age', 'deletion_residual', 'dependency_autonomy', 'dormant_revive',
      'encounter_distraction_rate', 'encounter_spark_rate', 'index_lag', 'index_retry', 'mode_misroute',
      'provenance_coverage', 'recall_success', 'tool_share', 'touch_attestation',
      'touch_side_effects', 'write_gate_pass_rate',
    ].sort(),
  );
  for (const name of required) {
    if (METRIC_DICTIONARY[name].wiring === PARTIAL) continue;
    assert.equal(METRIC_DICTIONARY[name].wiring, NOT_WIRED);
  }
});

test('rate: 0/0 is unknown (null), not a successful zero; bad ratios throw', () => {
  assert.equal(rate(1, 4), 0.25);
  assert.equal(rate(0, 4), 0);
  assert.equal(rate(0, 0), null);
  assert.throws(() => rate(-1, 2), RangeError);
  assert.throws(() => rate(3, 2), RangeError);
  assert.throws(() => rate(1, Number.NaN), TypeError);
});

test('metric event contract: join ids/enums allowed, raw prose fields rejected', () => {
  const valid = {
    metric: 'write_gate_attempt',
    at: AT,
    recordId: 'rec_1',
    opKey: 'op_1',
    turnId: 'turn_1',
    mode: 'task',
    outcome: 'passed',
    hash: 'a'.repeat(64),
  };
  assert.deepEqual(validateMetricEvent(valid), { ok: true, violations: [] });

  for (const forbidden of ['herWords', 'gist', 'quote', 'text', 'url']) {
    const bad = validateMetricEvent({ ...valid, [forbidden]: 'her raw words' });
    assert.equal(bad.ok, false, `${forbidden} must be rejected`);
    assert.ok(bad.violations.some((line) => line.includes(forbidden)));
  }
  assert.equal(validateMetricEvent({ ...valid, unknownField: 'x' }).ok, false);
  assert.equal(validateMetricEvent({ ...valid, mode: 'ultra' }).ok, false);
  assert.equal(validateMetricEvent({ ...valid, at: 'not-a-time' }).ok, false);
  assert.equal(validateMetricEvent({ ...valid, recordId: 'r'.repeat(201) }).ok, false);
  assert.equal(validateMetricEvent({ ...valid, hash: 'plain prose' }).ok, false);
  assert.equal(validateMetricEvent({ ...valid, metric: '' }).ok, false);
  assert.equal(validateMetricEvent(null).ok, false);

  // Enum fields are whitelists too: prose, unknown values and non-enum strings
  // must not become a leak channel.
  const enumFields = {
    entry: 'curiosity', via: 'explore', attestation: 'self_report',
    fromState: 'cooling', toState: 'fresh', outcome: 'passed', reason: 'NO_HER_WORDS',
  };
  assert.equal(validateMetricEvent({ ...valid, ...enumFields }).ok, true);
  for (const field of Object.keys(enumFields)) {
    const bad = validateMetricEvent({ ...valid, [field]: '她的原话：这是一段不该进指标流的文本' });
    assert.equal(bad.ok, false, `${field} prose must be rejected`);
    assert.ok(bad.violations.some((line) => line.startsWith(`${field} must be one of`)));
    assert.equal(validateMetricEvent({ ...valid, [field]: 'unknown_enum_value' }).ok, false);
  }
  assert.equal(validateMetricEvent({ ...valid, metric: '她的原话' }).ok, false);
  assert.equal(validateMetricEvent({ ...valid, metric: 'unknown_event' }).ok, false);
  assert.equal(validateMetricEvent({ ...valid, recordId: '她说的原文' }).ok, false);
  assert.equal(validateMetricEvent({ ...valid, opKey: 'op key with spaces' }).ok, false);
  assert.equal(validateMetricEvent({ ...valid, hit: 'her prose' }).ok, false);
  assert.equal(validateMetricEvent({ ...valid, hit: true }).ok, true);
  assert.equal(
    validateMetricEvent({ metric: 'write_gate_attempt', at: AT }).ok,
    false,
    'an event without any join id or sampleId is rejected',
  );
  assert.equal(
    validateMetricEvent({ metric: 'write_gate_attempt', at: AT, sampleId: 'sample_1' }).ok,
    true,
    'sampleId alone is a join key',
  );
});

test('write_gate_pass_rate: anchor excluded; opKey replay counted once; gate reasons in denominator', () => {
  const attempts = [
    { entry: 'curiosity', opKey: 'o1', outcome: 'passed' },
    { entry: 'curiosity', opKey: 'o2', outcome: 'passed' },
    { entry: 'curiosity', opKey: 'o3', outcome: 'no_her_words' },
    { entry: 'curiosity', opKey: 'o4', outcome: 'not_curious' },
    { entry: 'curiosity', opKey: 'o5', outcome: 'pending_sensitive' },
    { entry: 'curiosity', opKey: 'o1', outcome: 'passed', replayed: true },
    { entry: 'curiosity', opKey: 'o2', outcome: 'passed' },
    { entry: 'anchor', opKey: 'a1', outcome: 'passed' },
    { entry: 'anchor', opKey: 'a2', outcome: 'passed' },
    { entry: 'curiosity', opKey: 'o6', outcome: 'invalid' },
    { entry: 'curiosity', opKey: 'o7', outcome: 'weird_new_outcome' },
  ];
  const out = writeGatePassRate(attempts);
  assert.equal(out.denominator, 5);
  assert.equal(out.numerator, 2);
  assert.equal(out.rate, 0.4);
  assert.deepEqual(out.outcomes, {
    passed: 2, not_curious: 1, no_her_words: 1, pending_sensitive: 1,
  });
  assert.equal(out.excluded.anchor, 2);
  assert.equal(out.excluded.replay, 2);
  assert.equal(out.excluded.invalid, 2);

  // Anchor-only window: 0 curiosity requests -> rate is unknown, never 0.
  const anchorOnly = writeGatePassRate([
    { entry: 'anchor', opKey: 'a1', outcome: 'passed' },
    { entry: 'anchor', opKey: 'a2', outcome: 'passed' },
  ]);
  assert.equal(anchorOnly.denominator, 0);
  assert.equal(anchorOnly.rate, null);
  assert.equal(anchorOnly.excluded.anchor, 2);
});

test('recall_success: denominator is recall candidates (turnId+recordId), never injection count', () => {
  const candidates = [
    { turnId: 't1', recordId: 'r1', outcome: 'used' },
    { turnId: 't2', recordId: 'r1', outcome: 'used' },
    { turnId: 't2', recordId: 'r2', outcome: 'not_used' },
    { turnId: 't3', recordId: 'r1', outcome: 'corrected' },
    { turnId: 't4', recordId: 'r1', outcome: 'pending' },
    { turnId: 't5', recordId: 'r1', outcome: 'dropped', injections: 50 },
    { turnId: 't1', recordId: 'r1', outcome: 'used' },
  ];
  const out = recallSuccess(candidates);
  assert.equal(out.denominator, 4);
  assert.equal(out.numerator, 2);
  assert.equal(out.rate, 0.5);
  assert.equal(out.pending, 1);
  assert.equal(out.excluded.dropped, 1);
  assert.equal(out.excluded.duplicate, 1);

  // More injections / duplicate candidate rows must not inflate the denominator.
  const withInjections = candidates.map((row) => (
    row.outcome === 'dropped' ? { ...row, injections: 5000 } : row
  ));
  const withDuplicates = [
    ...withInjections,
    ...Array.from({ length: 50 }, () => ({ turnId: 't1', recordId: 'r1', outcome: 'used' })),
  ];
  assert.equal(recallSuccess(withInjections).denominator, 4);
  assert.equal(recallSuccess(withDuplicates).denominator, 4);
  assert.equal(recallSuccess(withDuplicates).numerator, 2);
  // 0 candidates is unknown, not 0% success.
  assert.equal(recallSuccess([]).rate, null);
});

test('callback_hit: denominator is evaluated said callbacks only; dropped never enters it', () => {
  const rows = [
    { type: 'said', callbackId: 'cb1', hit: true },
    { type: 'said', callbackId: 'cb2', hit: false },
    { type: 'said', callbackId: 'cb3', hit: null },
    { type: 'said', callbackId: 'cb1', hit: true },
    { type: 'dropped', callbackId: 'cb4', reason: 'quota' },
    { type: 'dropped', callbackId: 'cb5', reason: 'dnm' },
    { type: 'dropped', callbackId: 'cb4', reason: 'quota' },
    { type: 'candidate', callbackId: 'cb6' },
  ];
  const out = callbackFunnel(rows);
  assert.equal(out.said, 3);
  assert.equal(out.evaluated, 2);
  assert.equal(out.hits, 1);
  assert.equal(out.hitRate, 0.5);
  assert.equal(out.awaiting, 1);
  assert.equal(out.dropped, 2);
  assert.deepEqual(out.droppedByReason, { quota: 1, dnm: 1 });
  assert.equal(out.invalid, 1);

  const manyDropped = [
    ...rows,
    ...Array.from({ length: 100 }, (_, index) => ({
      type: 'dropped', callbackId: `extra_${index}`, reason: 'quota',
    })),
  ];
  assert.equal(callbackFunnel(manyDropped).hitRate, 0.5);
  assert.equal(callbackFunnel(manyDropped).dropped, 102);
  // All dropped: nobody said a callback, so hit rate is unknown (null).
  assert.equal(callbackFunnel([{ type: 'dropped', callbackId: 'cb7', reason: 'quota' }]).hitRate, null);
});

test('encounter metrics: spark denominator is the closed noticed cohort; open awaits TTL', () => {
  const rows = [
    { encounterId: 'e1', state: 'sparked', distracted: true },
    { encounterId: 'e2', state: 'ignored', distracted: false },
    { encounterId: 'e3', state: 'expired', distracted: null },
    { encounterId: 'e4', state: 'noticed' },
    { encounterId: 'e5', state: 'bogus' },
  ];
  const out = encounterMetrics(rows);
  assert.equal(out.spark.noticed, 4);
  assert.equal(out.spark.open, 1);
  assert.equal(out.spark.closed, 3);
  assert.equal(out.spark.sparked, 1);
  assert.equal(out.spark.rate, 1 / 3);
  assert.equal(out.distraction.observed, 2);
  assert.equal(out.distraction.distracted, 1);
  assert.equal(out.distraction.rate, 0.5);
  assert.equal(out.invalid, 1);
  assert.equal(encounterMetrics([]).spark.rate, null);
});

test('mode_misroute: distinct routed turns with valid modes; by-mode denominator is explicit', () => {
  const rows = [
    { turnId: 't1', mode: 'companion', corrected: true },
    { turnId: 't2', mode: 'companion', corrected: false },
    { turnId: 't3', mode: 'task', corrected: true },
    { turnId: 't4', mode: 'mixed', corrected: false },
    { turnId: 't4', mode: 'mixed', corrected: false },
    { turnId: 't5', mode: 'nonsense', corrected: true },
  ];
  const out = modeMisrouteRate(rows);
  assert.equal(out.denominator, 4);
  assert.equal(out.numerator, 2);
  assert.equal(out.rate, 0.5);
  assert.equal(out.duplicate, 1);
  assert.equal(out.invalid, 1);
  assert.deepEqual(out.byMode.companion, { denominator: 2, numerator: 1, rate: 0.5 });
  assert.deepEqual(out.byMode.task, { denominator: 1, numerator: 1, rate: 1 });
  assert.deepEqual(out.byMode.mixed, { denominator: 1, numerator: 0, rate: 0 });
});

test('dormant_revive: revive counts; 14/30 reuse denominators exclude immature windows', () => {
  const rows = [
    {
      touchId: 't1', recordId: 'r1', fromState: 'cooling', toState: 'fresh', via: 'self_recall',
      mature14: true, reused14: true, mature30: true, reused30: true,
    },
    {
      touchId: 't2', recordId: 'r2', fromState: 'dormant', toState: 'fresh', via: 'explore',
      mature14: true, reused14: false, mature30: false, reused30: false,
    },
    {
      touchId: 't3', recordId: 'r3', fromState: 'cooling', toState: 'fresh', via: 'explore',
      mature14: false, reused14: false, mature30: false,
    },
    { touchId: 't4', recordId: 'r4', fromState: 'fresh', toState: 'fresh', via: 'explore' },
    {
      touchId: 't1', recordId: 'r1', fromState: 'cooling', toState: 'fresh', via: 'self_recall',
      mature14: true, reused14: true, mature30: true, reused30: true,
    },
  ];
  const out = dormantReviveRates(rows);
  assert.equal(out.revives, 3);
  assert.deepEqual(out.byFromState, { cooling: 2, dormant: 1 });
  assert.equal(out.reuse14.denominator, 2);
  assert.equal(out.reuse14.numerator, 1);
  assert.equal(out.reuse14.rate, 0.5);
  assert.equal(out.reuse30.denominator, 1);
  assert.equal(out.reuse30.numerator, 1);
  assert.equal(out.reuse30.rate, 1);
  assert.equal(out.excluded.notRevive, 1);
  assert.equal(out.excluded.duplicate, 1);
  assert.equal(dormantReviveRates([]).reuse14.rate, null);
});

test('contradiction_age: open only, needs_more vs waiting_evidence, age from detectedAt', () => {
  const rows = [
    { contradictionId: 'c1', state: 'open', resolution: 'needs_more', detectedAt: '2026-12-17T00:00:00.000Z' },
    { contradictionId: 'c2', state: 'open', resolution: null, detectedAt: '2026-12-25T00:00:00.000Z' },
    { contradictionId: 'c3', state: 'resolved', resolution: 'superseded', detectedAt: '2026-12-01T00:00:00.000Z' },
    { contradictionId: 'c4', state: 'dismissed', resolution: 'dismissed', detectedAt: '2026-12-02T00:00:00.000Z' },
    { contradictionId: 'c5', state: 'open', detectedAt: '2026-12-21T00:00:00.000Z' },
  ];
  const out = contradictionAges(rows, AT);
  assert.equal(out.open, 3);
  assert.equal(out.closed, 2);
  assert.equal(out.groups.needs_more.count, 1);
  assert.equal(out.groups.needs_more.maxAgeDays, 10);
  assert.equal(out.groups.waiting_evidence.count, 2);
  assert.equal(out.groups.waiting_evidence.meanAgeDays, 4);
  assert.equal(out.groups.waiting_evidence.maxAgeDays, 6);
  assert.equal(out.meanAgeDays, 6);
  assert.equal(out.maxAgeDays, 10);
});

test('provenance_coverage: forgotten records excluded; union of provenance links counted', () => {
  const records = [
    { recordId: 'r1', state: 'active', kind: 'episodic', hasEvidenceLink: true, externalEvidence: true },
    { recordId: 'r2', state: 'active', kind: 'semantic', hasQuestionOrigin: true },
    { recordId: 'r3', state: 'active', kind: 'semantic', entry: 'anchor', hasAnchorSourceRef: true },
    { recordId: 'r4', state: 'provisional', kind: 'procedural' },
    { recordId: 'r5', state: 'forgotten', kind: 'episodic', hasEvidenceLink: true },
    { recordId: 'r6', state: 'superseded', kind: 'semantic', hasEvidenceLink: true, externalEvidence: true },
  ];
  const out = provenanceCoverage(records);
  assert.equal(out.denominator, 5);
  assert.equal(out.numerator, 4);
  assert.equal(out.rate, 0.8);
  assert.equal(out.excluded.forgotten, 1);
  assert.equal(out.byKind.semantic.denominator, 3);
  assert.equal(out.byKind.semantic.numerator, 3);
  assert.equal(out.byKind.procedural.numerator, 0);
  assert.equal(out.byKind.procedural.rate, 0);
  assert.equal(out.byExternalEvidence.external.numerator, 2);
  assert.equal(out.byExternalEvidence.external.denominator, 2);
  assert.equal(out.byExternalEvidence.not_external.denominator, 3);
  assert.equal(out.byExternalEvidence.not_external.numerator, 2);
});

test('deletion_residual: hard zero on live-surface reports; invalid/empty fails closed', () => {
  const zeroReports = [{ residual: 0 }, { deletion_residual: 0 }, { residual: 0 }];
  const clean = deletionResidualSummary(zeroReports);
  assert.equal(clean.cases, 3);
  assert.equal(clean.zero, 3);
  assert.equal(clean.nonzero, 0);
  assert.equal(clean.allZero, true);
  assert.equal(clean.nonzeroRate, 0);

  const dirty = deletionResidualSummary([...zeroReports, { residual: 2 }]);
  assert.equal(dirty.cases, 4);
  assert.equal(dirty.nonzero, 1);
  assert.equal(dirty.maxResidual, 2);
  assert.equal(dirty.allZero, false);
  assert.equal(dirty.nonzeroRate, 0.25);

  assert.equal(deletionResidualSummary([]).allZero, null);
  const missing = deletionResidualSummary([{ residual: 0 }, { recordId: 'r_numeric_missing' }]);
  assert.equal(missing.invalid, 1);
  assert.equal(missing.allZero, false);
});

test('touchSideEffects unit: synthetic snapshots diff only the four touch fields (not an acceptance run)', () => {
  const before = [
    {
      recordId: 'rec_1', lastTouchedAt: '2026-12-20T00:00:00.000Z', touchCount: 0,
      curiosityState: 'cooling', touchKinds: ['explore'],
    },
    {
      recordId: 'rec_2', lastTouchedAt: '2026-12-19T00:00:00.000Z', touchCount: 2,
      curiosityState: 'dormant', touchKinds: ['self_recall'],
    },
  ];
  // This is a SYNTHETIC unit fixture for the diff helper only. The real
  // 50-injection acceptance is the next test, using the actual provider/handle
  // path (handle.internal.projectForStep) and real repository snapshots.
  assert.equal(touchSideEffects(before, structuredClone(before)).touch_side_effects, 0);

  const changed = structuredClone(before);
  changed[0].touchCount = 1;
  const failed = touchSideEffects(before, changed);
  assert.equal(failed.touch_side_effects, 1);
  assert.equal(failed.changes.length, 1);
  assert.equal(failed.changes[0].field, 'touchCount');
  assert.equal(failed.changes[0].recordId, 'rec_1');

  const stateChanged = structuredClone(before);
  stateChanged[1].curiosityState = 'fresh';
  assert.equal(touchSideEffects(before, stateChanged).touch_side_effects, 1);
  assert.deepEqual(touchSideEffects(before, before.slice(1)).removedRecordIds, ['rec_1']);
  assert.deepEqual(touchSideEffects(before.slice(1), before).addedRecordIds, ['rec_1']);
});

test('touch_side_effects: 50 real handle.internal.projectForStep calls (provider path) change zero touch fields', async (t) => {
  const { repo, handle } = makeInjectionWiring(t);
  addInjectionRecord(repo, 'rec_metrics_fifty', {
    curiosityState: 'fresh', lastTouchedAt: INJ_OLD, touchCount: 0,
  });
  addInjectionRecord(repo, 'rec_metrics_fifty_other', {
    curiosityState: 'cooling', lastTouchedAt: INJ_OLD, touchCount: 2,
  });
  const recordsBefore = structuredClone(repo.findRecords({}));
  const fieldsBefore = touchFieldSnapshot(repo.findRecords({}));
  const touchesBefore = repo.findTouches({}).length;
  const auditsBefore = repo.findAudits({}).length;
  const metaBefore = repo.listMeta();

  let changedFields = 0;
  for (let index = 0; index < 50; index += 1) {
    const turnId = `turn-metrics-fifty-${index}`;
    const out = await handle.internal.projectForStep({
      sessionId: INJ_SESSION,
      context: { channelId: INJ_OWNER_DESK },
      query: '渡鸦',
      turnId,
      projection: { turnId, sections: [], context: [] },
    });
    assert.equal(out.ok, true);
    assert.ok(out.clues.length >= 1);
    assert.ok(out.shownRecordIds.includes('rec_metrics_fifty'));
    changedFields += touchSideEffects(
      fieldsBefore,
      touchFieldSnapshot(repo.findRecords({})),
    ).touch_side_effects;
  }

  assert.equal(changedFields, 0, '50 real projectForStep injections must change zero touch fields');
  assert.deepEqual(repo.findRecords({}), recordsBefore, 'full records must equal before');
  assert.equal(repo.findTouches({}).length, touchesBefore);
  assert.equal(repo.findAudits({}).length, auditsBefore);
  assert.deepEqual(repo.listMeta(), metaBefore);
  for (const beforeRecord of fieldsBefore) {
    const now = repo.getRecord(beforeRecord.recordId);
    assert.equal(now.lastTouchedAt, beforeRecord.lastTouchedAt);
    assert.equal(now.touchCount, beforeRecord.touchCount);
    assert.equal(now.curiosityState, beforeRecord.curiosityState);
  }

  const blocked = handle.internal.curiosity_touch({
    sessionId: INJ_SESSION,
    context: { channelId: INJ_OWNER_DESK },
    recordId: 'rec_metrics_fifty',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-metrics-fifty-49',
    attemptId: 'metrics-fifty-blocked',
    turnId: 'turn-metrics-fifty-49',
  });
  assert.equal(blocked.applied, false);
  assert.equal(blocked.code, 'INJECTED_THIS_TURN');
  assert.equal(repo.getRecord('rec_metrics_fifty').touchCount, 0);
  assert.equal(repo.getRecord('rec_metrics_fifty').lastTouchedAt, INJ_OLD);
});

test('touch_attestation: distribution over successful touches only; self_recall sampling separate', () => {
  const touches = [
    { touchId: 't1', success: true, attestation: 'self_report', via: 'self_recall', sampled: true, sampleConfirmed: true },
    { touchId: 't2', success: true, attestation: 'self_report', via: 'self_recall', sampled: true, sampleConfirmed: false },
    { touchId: 't3', success: true, attestation: 'instrumented', via: 'explore' },
    { touchId: 't4', success: false, attestation: 'self_report', via: 'self_recall' },
  ];
  const out = touchAttestation(touches);
  assert.equal(out.denominator, 3);
  assert.deepEqual(out.byAttestation, { self_report: 2, instrumented: 1 });
  assert.deepEqual(out.byVia, { explore: 1, self_recall: 2 });
  assert.equal(out.selfRecallSelfReport, 2);
  assert.deepEqual(out.sampling, { sampled: 2, confirmed: 1, rate: 0.5 });
  assert.equal(out.excluded.failed, 1);
  assert.equal(touchAttestation([]).sampling.rate, null);
});

test('anchor_stats: due review denominator uses reviewAt <= now, upcoming is excluded', () => {
  const anchors = [
    { anchorKind: 'owner_directive', reviewAt: '2026-12-20T00:00:00.000Z', reviewed: true },
    { anchorKind: 'safety', reviewAt: '2026-12-27T00:00:00.000Z', reviewed: false },
    { anchorKind: 'preference', reviewAt: '2027-01-01T00:00:00.000Z', reviewed: false },
    { anchorKind: 'commitment' },
  ];
  const out = anchorStats(anchors, AT);
  assert.equal(out.total, 4);
  assert.equal(out.byKind.owner_directive, 1);
  assert.equal(out.byKind.safety, 1);
  assert.equal(out.byKind.preference, 1);
  assert.equal(out.byKind.commitment, 1);
  assert.equal(out.due, 2);
  assert.equal(out.reviewedDue, 1);
  assert.equal(out.reviewRate, 0.5);
  assert.equal(out.upcoming, 1);
  assert.equal(out.invalidReviewAt, 1);
});

test('tool_share: self-initiated only; explicit user-requested excluded; descriptive only', () => {
  const turns = [
    { mode: 'task', selfInitiated: true },
    { mode: 'companion', selfInitiated: true },
    { mode: 'mixed', selfInitiated: true },
    { mode: 'task', userRequested: true },
    { mode: 'task', selfInitiated: false },
    { mode: 'nonsense', selfInitiated: true },
  ];
  const out = toolShare(turns);
  assert.equal(out.total, 3);
  assert.equal(out.task, 1);
  assert.equal(out.companion, 1);
  assert.equal(out.mixed, 1);
  assert.equal(out.taskShare, 0.333333);
  assert.equal(out.target, 0.33);
  assert.equal(out.descriptiveOnly, true);
  assert.equal(toolShare([]), null);
  assert.equal(toolShare([{ mode: 'task', userRequested: true }]), null);
});
