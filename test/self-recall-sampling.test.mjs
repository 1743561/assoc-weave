import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SELF_RECALL_SAMPLING_DEFAULT_SEED,
  SELF_RECALL_SAMPLING_RATES,
  SELF_RECALL_SAMPLING_VERSION,
  isSelfRecallSampleCandidate,
  sampleSelfRecallTouches,
  sampleSelfRecallTouchesFromStore,
} from '../src/services/self-recall-sampling.mjs';

function sampleTouch(index, overrides = {}) {
  return {
    id: `touch_x02_${index}`,
    recordId: `rec_x02_${index}`,
    via: 'self_recall',
    success: true,
    attestation: 'self_report',
    at: `2027-01-${String(1 + (index % 28)).padStart(2, '0')}T04:00:00.000Z`,
    opKey: `op_x02_${index}`,
    sourceRef: `answer:${index}`,
    ...overrides,
  };
}

test('X-02 sampling: only successful self_recall self_report touch-audit rows are candidates', () => {
  assert.equal(isSelfRecallSampleCandidate(sampleTouch(1)), true);
  assert.equal(isSelfRecallSampleCandidate(sampleTouch(2, { via: 'explore', attestation: 'instrumented' })), false);
  assert.equal(isSelfRecallSampleCandidate(sampleTouch(3, { attestation: 'instrumented' })), false);
  assert.equal(isSelfRecallSampleCandidate(sampleTouch(4, { success: false })), false);
  assert.equal(isSelfRecallSampleCandidate(null), false);

  const input = [
    sampleTouch(1),
    sampleTouch(2, { via: 'explore', attestation: 'instrumented' }),
    sampleTouch(3, { success: false }),
    sampleTouch(4, { attestation: 'instrumented' }),
    sampleTouch(5),
  ];
  const before = structuredClone(input);
  const out = sampleSelfRecallTouches(input, { rate: 1 });
  assert.equal(out.ok, true);
  assert.equal(out.schema, SELF_RECALL_SAMPLING_VERSION);
  assert.equal(out.eligible, 2);
  assert.equal(out.sampled, 2);
  assert.deepEqual(out.samples.map((row) => row.touchId).sort(), ['touch_x02_1', 'touch_x02_5']);
  assert.deepEqual(input, before, 'sampling must not mutate the touch-audit rows');
  for (const row of out.samples) {
    assert.equal(row.via, 'self_recall');
    assert.equal(row.attestation, 'self_report');
    assert.equal(row.sampled, true);
    assert.equal(row.sampleConfirmed, null);
    assert.equal(row.reviewStatus, 'pending_x08_owner_blind_review');
    assert.match(row.sampleId, /^srs_[0-9a-f]{16}$/);
    assert.ok(row.recordId && row.sourceRef && row.at && row.opKey);
  }
});

test('X-02 sampling: deterministic 5%/10% buckets, seed-reproducible, and 0/1 clamps', () => {
  const touches = Array.from({ length: 2000 }, (_, index) => sampleTouch(index + 1));

  const five = sampleSelfRecallTouches(touches, {
    rate: SELF_RECALL_SAMPLING_RATES.baseline,
    seed: SELF_RECALL_SAMPLING_DEFAULT_SEED,
  });
  const fiveAgain = sampleSelfRecallTouches(touches, {
    rate: SELF_RECALL_SAMPLING_RATES.baseline,
    seed: SELF_RECALL_SAMPLING_DEFAULT_SEED,
  });
  const ten = sampleSelfRecallTouches(touches, {
    rate: SELF_RECALL_SAMPLING_RATES.intensified,
    seed: SELF_RECALL_SAMPLING_DEFAULT_SEED,
  });
  const otherSeed = sampleSelfRecallTouches(touches, { rate: 0.05, seed: 'another-seed' });

  assert.equal(five.schema, SELF_RECALL_SAMPLING_VERSION);
  assert.deepEqual(five, fiveAgain, 'same seed must reproduce the same sample');
  assert.ok(five.sampled > 40 && five.sampled < 160, `5% sample unexpectedly ${five.sampled}`);
  assert.ok(ten.sampled > five.sampled, '10% must include at least the 5% sample size');
  assert.ok(ten.sampled > 130 && ten.sampled < 270, `10% sample unexpectedly ${ten.sampled}`);
  assert.equal(new Set(five.samples.map((row) => row.sampleId)).size, five.sampled);
  assert.notDeepEqual(
    five.samples.map((row) => row.touchId),
    otherSeed.samples.map((row) => row.touchId),
    'a different seed should change the draw (deterministic per seed)',
  );
  // Deterministic bucketing: every 10% sample is also in the 10% population's
  // top-level count; we only assert inclusion for the 5% subset if seeded equally:
  assert.ok(ten.sampled >= five.sampled);

  assert.equal(sampleSelfRecallTouches(touches, { rate: 0 }).sampled, 0);
  const all = sampleSelfRecallTouches(touches, { rate: 1 });
  assert.equal(all.eligible, 2000);
  assert.equal(all.sampled, 2000);
  assert.throws(() => sampleSelfRecallTouches(touches, { rate: 1.1 }), /sampling rate/);
  assert.throws(() => sampleSelfRecallTouches(touches, { rate: -0.1 }), /sampling rate/);
  assert.throws(() => sampleSelfRecallTouches(touches, { rate: '5%' }), /sampling rate/);
  assert.throws(() => sampleSelfRecallTouches('not-an-array'), /touches must be an array/);
});

test('X-02 sampling: the store wrapper reads fm_touch only and never writes', () => {
  const calls = [];
  const rows = [sampleTouch(1), sampleTouch(2), sampleTouch(3, { success: false })];
  const store = {
    findTouches(filter) {
      calls.push(filter);
      return rows;
    },
  };
  const out = sampleSelfRecallTouchesFromStore(store, { rate: 1 });
  assert.equal(out.ok, true);
  assert.equal(out.eligible, 2);
  assert.equal(out.sampled, 2);
  assert.deepEqual(calls, [{}], 'the helper only calls findTouches({}) once (read-only audit source)');
  assert.throws(() => sampleSelfRecallTouchesFromStore({}), /findTouches/);
});
