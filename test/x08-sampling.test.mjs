import test from 'node:test';
import assert from 'node:assert/strict';

import {
  X08_ANSWERED_LABELS,
  X08_AUTO_WRITE_LABELS,
  X08_DEPENDENCY_AUTONOMY_SCHEMA,
  X08_SAMPLING_VERSION,
  X08_SELF_RECALL_LABELS,
  buildAnsweredReviewPacket,
  buildAutoWriteReviewPacket,
  buildSelfRecallBlindPacket,
  buildX08SamplingBundle,
  selectDeterministicSample,
  summarizeDependencyAutonomy,
  summarizeReviewLabels,
  summarizeSelfRecallReview,
  validateDependencyAutonomyResponse,
} from '../src/services/x08-sampling.mjs';

const FIXED = '2027-02-01T04:00:00.000Z';

function records(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: `rec-${String(i + 1).padStart(2, '0')}`,
    entry: 'curiosity',
    kind: i % 2 === 0 ? 'episodic' : 'semantic',
    gist: `自动写入 ${i + 1}`,
    herWords: `原话 ${i + 1}`,
    confidence: 0.3,
    state: 'provisional',
    curiosityState: 'fresh',
    createdAt: FIXED,
  }));
}

test('x08: deterministic sampling is reproducible, bounded, de-duplicated and non-mutating', () => {
  const items = records(30);
  const snapshot = JSON.stringify(items);
  const a = selectDeterministicSample(items, { size: 20, seed: 's1', namespace: 'ns', idPrefix: 'x08aw' });
  const b = selectDeterministicSample(items, { size: 20, seed: 's1', namespace: 'ns', idPrefix: 'x08aw' });
  assert.deepEqual(a, b);
  assert.equal(a.eligible, 30);
  assert.equal(a.sampled, 20);
  assert.equal(new Set(a.samples.map((s) => s.sampleId)).size, 20);
  assert.equal(new Set(a.samples.map((s) => s.item.id)).size, 20);
  assert.match(a.samples[0].sampleId, /^x08aw_[0-9a-f]{16}$/);
  assert.equal(JSON.stringify(items), snapshot, 'input must not be mutated');

  const c = selectDeterministicSample(items, { size: 20, seed: 's2', namespace: 'ns', idPrefix: 'x08aw' });
  assert.notDeepEqual(a.samples.map((s) => s.item.id), c.samples.map((s) => s.item.id));

  const dup = selectDeterministicSample([...items, { ...items[0] }, null, {}, { id: '' }], { size: 100 });
  assert.equal(dup.eligible, 30);
  assert.equal(dup.sampled, 30, 'size larger than eligible yields all eligible (no fabrication)');

  const zero = selectDeterministicSample(items, { size: 0 });
  assert.equal(zero.sampled, 0);
  assert.throws(() => selectDeterministicSample(items, { size: -1 }), RangeError);
  assert.throws(() => selectDeterministicSample('nope'), TypeError);
});

test('x08: auto-write packet keeps only non-forgotten curiosity records and caps at 20 by default', () => {
  const rows = [
    ...records(25),
    { ...records(1)[0], id: 'anchor-1', entry: 'anchor' },
    { ...records(1)[0], id: 'forgotten-1', state: 'forgotten' },
    { ...records(1)[0], id: 'retracted-1', state: 'retracted' },
    { ...records(1)[0], id: 'nosig', gist: '   ' },
  ];
  const packet = buildAutoWriteReviewPacket(rows);
  assert.equal(packet.schema, X08_SAMPLING_VERSION);
  assert.equal(packet.packet, 'x08-auto-write-review');
  assert.equal(packet.eligible, 25);
  assert.equal(packet.sampled, 20);
  assert.equal(packet.items.length, 20);
  for (const item of packet.items) {
    assert.ok(item.recordId.startsWith('rec-'));
    assert.ok(item.gist.startsWith('自动写入'));
    assert.equal(item.kind === 'episodic' || item.kind === 'semantic', true);
    assert.equal(item.at, FIXED);
    assert.equal('herWords' in item, false);
    assert.equal('opKey' in item, false);
  }
  const repeat = buildAutoWriteReviewPacket(rows);
  assert.deepEqual(packet.items.map((i) => i.sampleId), repeat.items.map((i) => i.sampleId));

  const small = buildAutoWriteReviewPacket(records(3), { size: 20 });
  assert.equal(small.eligible, 3);
  assert.equal(small.sampled, 3, 'never fabricates up to 20');
  const none = buildAutoWriteReviewPacket([]);
  assert.equal(none.eligible, 0);
  assert.equal(none.sampled, 0);
  assert.deepEqual(none.items, []);
  assert.throws(() => buildAutoWriteReviewPacket(null), TypeError);
});

test('x08: answered packet keeps only answered questions with visible text and caps at 10 by default', () => {
  const questions = Array.from({ length: 14 }, (_, i) => ({
    id: `q-${i + 1}`,
    text: `问题 ${i + 1}`,
    herWords: `她的原话 ${i + 1}`,
    state: 'answered',
    updatedAt: FIXED,
  }));
  const packet = buildAnsweredReviewPacket([
    ...questions,
    { id: 'q-open', text: '还没答', state: 'open' },
    { id: 'q-empty', text: '   ', state: 'answered' },
  ]);
  assert.equal(packet.packet, 'x08-answered-review');
  assert.equal(packet.eligible, 14);
  assert.equal(packet.sampled, 10);
  assert.equal(packet.items.length, 10);
  for (const item of packet.items) {
    assert.ok(item.questionId.startsWith('q-'));
    assert.ok(item.text.startsWith('问题'));
    assert.equal(item.at, FIXED);
    assert.equal('state' in item, false);
  }
  const noState = buildAnsweredReviewPacket([{ id: 'q-x', text: '无状态字段也接受' }]);
  assert.equal(noState.sampled, 1);
  const none = buildAnsweredReviewPacket([]);
  assert.equal(none.sampled, 0);
  assert.deepEqual(none.items, []);
});

test('x08: self_recall blind packet strips opKey/prior labels and orders deterministically', () => {
  const samples = [
    { sampleId: 'srs_aa', touchId: 't1', recordId: 'r1', at: FIXED, opKey: 'secret-op', sourceRef: 'sr1', sampleConfirmed: true, reviewStatus: 'confirmed', via: 'self_recall', attestation: 'self_report' },
    { sampleId: 'srs_bb', touchId: 't2', recordId: 'r2', at: FIXED, opKey: 'secret-op2', sourceRef: 'sr2', sampleConfirmed: null, reviewStatus: 'pending_x08_owner_blind_review' },
    { sampleId: 'srs_bb', touchId: 't2-dup', recordId: 'r2', at: FIXED, opKey: 'dup' },
    { sampleId: '', touchId: 'bad' },
    null,
  ];
  const packet = buildSelfRecallBlindPacket(samples, { seed: 'seed-x', batchSize: 20, gistById: { r1: '她的旧事一' } });
  assert.equal(packet.packet, 'x08-self-recall-blind-review');
  assert.equal(packet.count, 2);
  assert.deepEqual(packet.stripped, ['opKey', 'sampleConfirmed', 'reviewStatus']);
  for (const item of packet.items) {
    assert.deepEqual(Object.keys(item).sort(), ['at', 'gist', 'recordId', 'sampleId', 'sourceRef']);
    assert.equal('opKey' in item, false);
    assert.equal('sampleConfirmed' in item, false);
    assert.equal('reviewStatus' in item, false);
  }
  assert.equal(packet.items.find((i) => i.recordId === 'r1').gist, '她的旧事一');
  assert.equal(packet.items.find((i) => i.recordId === 'r2').gist, null);
  const again = buildSelfRecallBlindPacket(samples, { seed: 'seed-x', batchSize: 20, gistById: { r1: '她的旧事一' } });
  assert.deepEqual(packet.items, again.items);
  const limited = buildSelfRecallBlindPacket(samples, { seed: 'seed-x', batchSize: 1 });
  assert.equal(limited.count, 1);
  const empty = buildSelfRecallBlindPacket([]);
  assert.equal(empty.count, 0);
  assert.deepEqual(empty.items, []);
});

test('x08: self_recall review summary reports n, four-way counts and Wilson 95% CI (or null when 0 reviewed)', () => {
  assert.deepEqual([...X08_SELF_RECALL_LABELS], ['confirmed', 'not_confirmed', 'uncertain', 'not_reviewed']);
  const labels = [
    ...Array.from({ length: 6 }, (_, i) => ({ sampleId: `a${i}`, label: 'confirmed' })),
    ...Array.from({ length: 2 }, (_, i) => ({ sampleId: `b${i}`, label: 'not_confirmed' })),
    { sampleId: 'c0', label: 'uncertain' },
    { sampleId: 'd0', label: 'uncertain' },
    { sampleId: 'e0', label: 'not_reviewed' },
  ];
  const summary = summarizeSelfRecallReview(labels);
  assert.equal(summary.total, 11);
  assert.equal(summary.reviewed, 10);
  assert.deepEqual(summary.counts, { confirmed: 6, not_confirmed: 2, uncertain: 2, not_reviewed: 1 });
  assert.equal(summary.confirmedRate, 0.6);
  assert.equal(summary.observationOnly, true);
  assert.ok(summary.wilson95.low > 0.25 && summary.wilson95.low < 0.6);
  assert.ok(summary.wilson95.high > 0.6 && summary.wilson95.high < 0.95);

  const zeroReviewed = summarizeSelfRecallReview([{ sampleId: 'x', label: 'not_reviewed' }]);
  assert.equal(zeroReviewed.reviewed, 0);
  assert.equal(zeroReviewed.confirmedRate, null);
  assert.equal(zeroReviewed.wilson95, null);

  const empty = summarizeSelfRecallReview([]);
  assert.equal(empty.total, 0);
  assert.equal(empty.confirmedRate, null);
  assert.equal(empty.wilson95, null);

  assert.throws(() => summarizeSelfRecallReview([{ sampleId: 'a', label: 'confirmed' }, { sampleId: 'a', label: 'confirmed' }]), RangeError);
  assert.throws(() => summarizeSelfRecallReview([{ sampleId: 'a', label: 'maybe' }]), RangeError);
  assert.throws(() => summarizeSelfRecallReview([{ label: 'confirmed' }]), TypeError);
  assert.throws(() => summarizeSelfRecallReview(null), TypeError);
});

test('x08: generic review labels summarise counts only and empty means no data', () => {
  assert.deepEqual([...X08_AUTO_WRITE_LABELS], ['accurate', 'inaccurate', 'uncertain', 'not_reviewed']);
  assert.deepEqual([...X08_ANSWERED_LABELS], ['accurate', 'inaccurate', 'uncertain', 'not_reviewed']);
  const s = summarizeReviewLabels([
    { sampleId: 'a', label: 'accurate' },
    { sampleId: 'b', label: 'accurate' },
    { sampleId: 'c', label: 'inaccurate' },
    { sampleId: 'd', label: 'uncertain' },
    { sampleId: 'e', label: 'not_reviewed' },
  ], X08_AUTO_WRITE_LABELS);
  assert.deepEqual(s.counts, { accurate: 2, inaccurate: 1, uncertain: 1, not_reviewed: 1 });
  assert.equal(s.total, 5);
  assert.equal(s.reviewed, 4);
  assert.equal(s.reviewedRate, 0.8);
  const empty = summarizeReviewLabels([], X08_AUTO_WRITE_LABELS);
  assert.equal(empty.total, 0);
  assert.equal(empty.reviewedRate, null);
  assert.throws(() => summarizeReviewLabels([{ sampleId: 'a', label: 'not_reviewed' }], ['accurate']), RangeError);
});

test('x08: dependency_autonomy schema validates responses and refuses to invent data', () => {
  assert.equal(X08_DEPENDENCY_AUTONOMY_SCHEMA.metric, 'dependency_autonomy');
  const valid = {
    metric: 'dependency_autonomy',
    wave: 'baseline',
    sampleId: 'anon-01',
    at: FIXED,
    lessRealContact: 3,
    canRefuse: 4,
    canPause: 5,
    counts: { paused: 0, refused: 1, disconnected: 0 },
  };
  const checked = validateDependencyAutonomyResponse(valid);
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.errors, []);
  assert.deepEqual(checked.normalized.counts, { paused: 0, refused: 1, disconnected: 0 });

  const bad = validateDependencyAutonomyResponse({
    ...valid, wave: 'week1', lessRealContact: 0, canRefuse: 6, canPause: 2.5, at: '2027-02-01', counts: { paused: -1, refused: 1 },
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.errors.some((e) => e.includes('wave')), true);
  assert.equal(bad.errors.some((e) => e.includes('lessRealContact')), true);
  assert.equal(bad.errors.some((e) => e.includes('canRefuse')), true);
  assert.equal(bad.errors.some((e) => e.includes('canPause')), true);
  assert.equal(bad.errors.some((e) => e.includes('at')), true);
  assert.equal(bad.errors.some((e) => e.includes('disconnected')), true);
  assert.equal(validateDependencyAutonomyResponse(null).ok, false);

  const empty = summarizeDependencyAutonomy([]);
  assert.equal(empty.total, 0);
  assert.equal(empty.byWave.baseline.n, 0);
  assert.equal(empty.byWave.baseline.lessRealContactMean, null);
  assert.equal(empty.byWave.day30.canPauseMean, null);

  const sum = summarizeDependencyAutonomy([
    valid,
    { ...valid, sampleId: 'anon-02', lessRealContact: 5, canRefuse: 2, counts: { paused: 1, refused: 0, disconnected: 2 } },
    { ...valid, sampleId: 'anon-01', wave: 'day30', lessRealContact: 4, canPause: 2, counts: { paused: 2, refused: 3, disconnected: 0 } },
  ]);
  assert.equal(sum.total, 3);
  assert.equal(sum.byWave.baseline.n, 2);
  assert.equal(sum.byWave.baseline.lessRealContactMean, 4);
  assert.equal(sum.byWave.baseline.canRefuseMean, 3);
  assert.deepEqual(sum.byWave.baseline.counts, { paused: 1, refused: 1, disconnected: 2 });
  assert.equal(sum.byWave.day30.n, 1);
  assert.equal(sum.byWave.day30.canPauseMean, 2);
  assert.equal(sum.observationOnly, true);
  assert.throws(() => summarizeDependencyAutonomy([{ ...valid, wave: 'nope' }]), RangeError);
});

test('x08: bundle builds all three packets from one seed and tolerates empty input without fabrication', () => {
  const bundle = buildX08SamplingBundle({
    autoWriteRecords: records(5),
    answeredQuestions: [{ id: 'q1', text: '问题一', state: 'answered', updatedAt: FIXED }],
    selfRecallSamples: [{ sampleId: 'srs_x', recordId: 'r1', at: FIXED, opKey: 'op' }],
  }, { seed: 'bundle-seed', autoWriteSize: 2, answeredSize: 1 });
  assert.equal(bundle.seed, 'bundle-seed');
  assert.equal(bundle.autoWrite.sampled, 2);
  assert.equal(bundle.autoWrite.seed, 'bundle-seed:auto-write');
  assert.equal(bundle.answered.sampled, 1);
  assert.equal(bundle.selfRecall.count, 1);
  assert.equal('opKey' in bundle.selfRecall.items[0], false);
  const again = buildX08SamplingBundle({
    autoWriteRecords: records(5),
    answeredQuestions: [{ id: 'q1', text: '问题一', state: 'answered', updatedAt: FIXED }],
    selfRecallSamples: [{ sampleId: 'srs_x', recordId: 'r1', at: FIXED, opKey: 'op' }],
  }, { seed: 'bundle-seed', autoWriteSize: 2, answeredSize: 1 });
  assert.deepEqual(bundle, again);

  const empty = buildX08SamplingBundle();
  assert.equal(empty.autoWrite.sampled, 0);
  assert.equal(empty.answered.sampled, 0);
  assert.equal(empty.selfRecall.count, 0);
});
