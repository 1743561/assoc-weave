import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CURIOSITY_COOLING_AFTER_MS,
  CURIOSITY_DORMANT_AFTER_MS,
  DAY_MS,
  MemoryRuleError,
  TOUCH_CODES,
  applyCuriosityTouch,
  applyDecay,
  curiosityStateAt,
  newCuriosityRecord,
  toEpochMs,
  toIsoTime,
} from '../src/index.mjs';

const LAST = '2026-01-01T00:00:00.000Z';
const LAST_MS = Date.parse(LAST);
const NOW = '2026-03-15T08:30:00.000Z';
const NOW_MS = Date.parse(NOW);

/** A fixed ISO time that is `ms` milliseconds after LAST. */
function atAge(ms) {
  return new Date(LAST_MS + ms).toISOString();
}

function curiosity(overrides = {}) {
  return newCuriosityRecord({
    id: 'rec-1',
    now: LAST,
    gist: '渡鸦能记住人脸，实验记录持续数年',
    herWords: '渡鸦真的记得住人脸吗？能记多久？',
    ...overrides,
  });
}

/** A cooling record whose last touch was LAST, with evidence and non-default scores. */
function staleCuriosity(overrides = {}) {
  return curiosity({
    confidence: 0.42,
    importance: 0.61,
    storageStrength: 0.37,
    retrievalStrength: 0.58,
    evidenceIds: ['ev-1', 'ev-2'],
    curiosityState: 'cooling',
    lastTouchedAt: LAST,
    touchCount: 2,
    touchKinds: ['explore', 'self_recall'],
    downgradedAt: '2026-01-20T00:00:00.000Z',
    ...overrides,
  });
}

function anchorRecord(overrides = {}) {
  return {
    id: 'anchor-1',
    kind: 'episodic',
    entry: 'anchor',
    gist: '主人说 5 月 21 日是生日',
    herWords: null,
    state: 'active',
    confidence: 0.9,
    importance: 0.95,
    storageStrength: 0.5,
    retrievalStrength: 1.0,
    evidenceIds: ['owner-message:21'],
    anchorKind: 'key_date',
    anchorSourceRef: 'owner-message:21',
    ownerConfirmed: true,
    reviewAt: '2027-05-21T00:00:00.000Z',
    pinned: false,
    paused: false,
    curiosityState: 'fresh',
    lastTouchedAt: LAST,
    touchCount: 0,
    touchKinds: [],
    downgradedAt: null,
    createdAt: LAST,
    updatedAt: LAST,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// curiosityStateAt: absolute-age boundaries
// ---------------------------------------------------------------------------

test('curiosityStateAt: 0 days is fresh', () => {
  assert.equal(curiosityStateAt({ lastTouchedAt: LAST, now: LAST }), 'fresh');
});

test('curiosityStateAt: 13.99 days is still fresh', () => {
  assert.equal(
    curiosityStateAt({ lastTouchedAt: LAST, now: atAge(Math.floor(13.99 * DAY_MS)) }),
    'fresh',
  );
});

test('curiosityStateAt: exactly 14 days is cooling', () => {
  assert.equal(curiosityStateAt({ lastTouchedAt: LAST, now: atAge(14 * DAY_MS) }), 'cooling');
});

test('curiosityStateAt: 27.99 days is still cooling', () => {
  assert.equal(
    curiosityStateAt({ lastTouchedAt: LAST, now: atAge(Math.floor(27.99 * DAY_MS)) }),
    'cooling',
  );
});

test('curiosityStateAt: exactly 28 days is dormant', () => {
  assert.equal(curiosityStateAt({ lastTouchedAt: LAST, now: atAge(28 * DAY_MS) }), 'dormant');
});

test('curiosityStateAt: 40 days is dormant', () => {
  assert.equal(curiosityStateAt({ lastTouchedAt: LAST, now: atAge(40 * DAY_MS) }), 'dormant');
});

test('curiosityStateAt: thresholds are configurable in milliseconds', () => {
  assert.equal(
    curiosityStateAt({ lastTouchedAt: LAST, now: atAge(999), coolingAfterMs: 1000, dormantAfterMs: 2000 }),
    'fresh',
  );
  assert.equal(
    curiosityStateAt({ lastTouchedAt: LAST, now: atAge(1000), coolingAfterMs: 1000, dormantAfterMs: 2000 }),
    'cooling',
  );
  assert.equal(
    curiosityStateAt({ lastTouchedAt: LAST, now: atAge(1999), coolingAfterMs: 1000, dormantAfterMs: 2000 }),
    'cooling',
  );
  assert.equal(
    curiosityStateAt({ lastTouchedAt: LAST, now: atAge(2000), coolingAfterMs: 1000, dormantAfterMs: 2000 }),
    'dormant',
  );
});

test('curiosityStateAt: defaults are the design 14/28 days', () => {
  assert.equal(CURIOSITY_COOLING_AFTER_MS, 14 * DAY_MS);
  assert.equal(CURIOSITY_DORMANT_AFTER_MS, 28 * DAY_MS);
  assert.equal(curiosityStateAt({ lastTouchedAt: LAST, now: atAge(14 * DAY_MS) }), 'cooling');
  assert.equal(curiosityStateAt({ lastTouchedAt: LAST, now: atAge(28 * DAY_MS) }), 'dormant');
});

test('curiosityStateAt: an invalid time throws MemoryRuleError(INVALID)', () => {
  for (const bad of ['not-a-time', '', null, undefined, NaN]) {
    assert.throws(
      () => curiosityStateAt({ lastTouchedAt: bad, now: NOW }),
      (error) => error instanceof MemoryRuleError && error.code === 'INVALID',
    );
    assert.throws(
      () => curiosityStateAt({ lastTouchedAt: LAST, now: bad }),
      (error) => error instanceof MemoryRuleError && error.code === 'INVALID',
    );
  }
});

test('time helpers: explicit offsets and bare dates are accepted; zone-less datetimes are not', () => {
  assert.equal(toIsoTime('2026-01-01T08:00:00+08:00'), '2026-01-01T00:00:00.000Z');
  assert.equal(toIsoTime('2026-01-01'), '2026-01-01T00:00:00.000Z');
  for (const bad of ['2026-01-01T00:00:00', '2026-02-30T00:00:00.000Z', '2026-13-01T00:00:00.000Z']) {
    assert.throws(
      () => toIsoTime(bad),
      (error) => error instanceof MemoryRuleError && error.code === 'INVALID',
      bad,
    );
  }
});

test('time helpers: low ISO years and the full epoch range work; out-of-range is MemoryRuleError(INVALID)', () => {
  assert.equal(toEpochMs('0050-01-01'), Date.parse('0050-01-01T00:00:00.000Z'));
  assert.equal(toIsoTime('0050-01-01'), '0050-01-01T00:00:00.000Z');
  assert.equal(toIsoTime('0050-01-01T08:00:00+08:00'), '0050-01-01T00:00:00.000Z');
  assert.equal(toEpochMs(8_640_000_000_000_000), 8_640_000_000_000_000);
  assert.equal(toIsoTime(8_640_000_000_000_000), '+275760-09-13T00:00:00.000Z');
  assert.equal(toEpochMs(-8_640_000_000_000_000), -8_640_000_000_000_000);

  for (const bad of [
    8_640_000_000_000_001,
    -8_640_000_000_000_001,
    Number.POSITIVE_INFINITY,
    Number.NaN,
  ]) {
    assert.throws(
      () => toEpochMs(bad),
      (error) => error instanceof MemoryRuleError && error.code === 'INVALID',
      String(bad),
    );
  }
  assert.throws(
    () => toIsoTime(8_640_000_000_000_001),
    (error) => error instanceof MemoryRuleError && error.code === 'INVALID',
    'out-of-range toIsoTime must be MemoryRuleError, not a raw RangeError',
  );
});

// ---------------------------------------------------------------------------
// applyDecay
// ---------------------------------------------------------------------------

test('applyDecay: fresh at 13.99 days stays fresh (new object, no field change)', () => {
  const record = curiosity();
  const now = atAge(Math.floor(13.99 * DAY_MS));
  const next = applyDecay(record, { now });
  assert.notStrictEqual(next, record);
  assert.deepEqual(next, record);
  assert.equal(next.curiosityState, 'fresh');
  assert.equal(next.downgradedAt, null);
});

test('applyDecay: fresh → cooling at 14 days; downgradedAt/updatedAt use provider now', () => {
  const record = curiosity();
  const snapshot = structuredClone(record);
  const now = atAge(14 * DAY_MS);
  const next = applyDecay(record, { now });

  assert.notStrictEqual(next, record);
  assert.deepEqual(record, snapshot, 'input record must not be mutated');
  assert.equal(next.curiosityState, 'cooling');
  assert.equal(next.downgradedAt, now);
  assert.equal(next.updatedAt, now);

  // Everything the design says not to touch stays byte-for-byte equal.
  assert.equal(next.confidence, record.confidence);
  assert.equal(next.importance, record.importance);
  assert.equal(next.storageStrength, record.storageStrength);
  assert.equal(next.retrievalStrength, record.retrievalStrength);
  assert.deepEqual(next.evidenceIds, record.evidenceIds);
  assert.equal(next.gist, record.gist);
  assert.equal(next.herWords, record.herWords);
  assert.equal(next.lastTouchedAt, LAST);
  assert.equal(next.touchCount, 0);
  assert.deepEqual(next.touchKinds, []);
});

test('applyDecay: cooling at 27.99 days stays cooling', () => {
  const record = curiosity({ curiosityState: 'cooling', downgradedAt: '2026-01-10T00:00:00.000Z' });
  const next = applyDecay(record, { now: atAge(Math.floor(27.99 * DAY_MS)) });
  assert.notStrictEqual(next, record);
  assert.deepEqual(next, record);
});

test('applyDecay: cooling → dormant at 28 days', () => {
  const record = curiosity({
    curiosityState: 'cooling',
    downgradedAt: '2026-01-10T00:00:00.000Z',
    touchCount: 3,
    touchKinds: ['explore'],
  });
  const now = atAge(28 * DAY_MS);
  const next = applyDecay(record, { now });
  assert.equal(next.curiosityState, 'dormant');
  assert.equal(next.downgradedAt, now);
  assert.equal(next.updatedAt, now);
  assert.equal(next.touchCount, 3);
  assert.deepEqual(next.touchKinds, ['explore']);
  assert.equal(next.confidence, record.confidence);
});

test('applyDecay: a fresh record at 40 days goes straight to dormant (one scan can catch up)', () => {
  const record = curiosity();
  const next = applyDecay(record, { now: atAge(40 * DAY_MS) });
  assert.equal(next.curiosityState, 'dormant');
  assert.equal(next.downgradedAt, atAge(40 * DAY_MS));
});

test('applyDecay: a dormant record at 40 days stays dormant and keeps its downgradedAt', () => {
  const record = curiosity({
    curiosityState: 'dormant',
    downgradedAt: '2026-02-01T00:00:00.000Z',
  });
  const next = applyDecay(record, { now: atAge(40 * DAY_MS) });
  assert.notStrictEqual(next, record);
  assert.deepEqual(next, record);
  assert.equal(next.downgradedAt, '2026-02-01T00:00:00.000Z');
});

test('applyDecay: only goes down; a young scan never promotes dormant/cooling', () => {
  const dormant = curiosity({
    curiosityState: 'dormant',
    downgradedAt: '2026-02-01T00:00:00.000Z',
  });
  assert.deepEqual(applyDecay(dormant, { now: atAge(DAY_MS) }), dormant);

  const cooling = curiosity({
    curiosityState: 'cooling',
    downgradedAt: '2026-02-01T00:00:00.000Z',
  });
  assert.deepEqual(applyDecay(cooling, { now: LAST }), cooling);
});

test('applyDecay: boundary uses absolute age, not when (or how often) decay was scanned', () => {
  const record = curiosity();
  // A no-op scan at day 10 must not shift the day-14 boundary.
  const day10 = applyDecay(record, { now: atAge(10 * DAY_MS) });
  assert.deepEqual(day10, record);

  const day14 = applyDecay(day10, { now: atAge(14 * DAY_MS) });
  assert.equal(day14.curiosityState, 'cooling', 'day 14 from lastTouchedAt, not from the first scan');
  assert.equal(day14.downgradedAt, atAge(14 * DAY_MS));

  // Repeated scans during the cooling window must not accumulate or drift.
  const later = applyDecay(day14, { now: atAge(27 * DAY_MS) });
  assert.equal(later.curiosityState, 'cooling');
  assert.equal(later.downgradedAt, day14.downgradedAt);

  const day28 = applyDecay(later, { now: atAge(28 * DAY_MS) });
  assert.equal(day28.curiosityState, 'dormant');
  assert.equal(day28.downgradedAt, atAge(28 * DAY_MS));
});

test('applyDecay: anchor is never touched by the 14/28-day clock', () => {
  const anchor = anchorRecord();
  const snapshot = structuredClone(anchor);
  const next = applyDecay(anchor, { now: atAge(40 * DAY_MS) });
  assert.notStrictEqual(next, anchor);
  assert.deepEqual(next, anchor);
  assert.deepEqual(anchor, snapshot);
  assert.equal(next.entry, 'anchor');
  assert.equal(next.curiosityState, 'fresh');
});

test('applyDecay: disputed/expired/forgotten/retracted/superseded records are skipped', () => {
  for (const state of ['disputed', 'expired', 'forgotten', 'retracted', 'superseded', 'archived']) {
    const record = curiosity({ state });
    const next = applyDecay(record, { now: atAge(40 * DAY_MS) });
    assert.deepEqual(next, record, `${state} must not decay`);
    assert.equal(next.curiosityState, 'fresh');
  }
});

test('applyDecay: missing, null, blank or non-string record state is fail-closed (not decayed)', () => {
  for (const state of [undefined, null, '', '   ', 1, true, {}, 'archived']) {
    const record = { ...curiosity(), state };
    const next = applyDecay(record, { now: atAge(40 * DAY_MS) });
    assert.deepEqual(next, record, `state=${JSON.stringify(state)} must not decay`);
    assert.equal(next.curiosityState, 'fresh');
  }
});

test('applyDecay: high importance (≥ 0.8) stops at cooling (cooling floor)', () => {
  const record = curiosity({ importance: 0.8 });
  const now = atAge(40 * DAY_MS);
  const next = applyDecay(record, { now });
  assert.equal(next.curiosityState, 'cooling');
  assert.equal(next.downgradedAt, now);
  // Once at the floor it stays cooling even on a later scan.
  const again = applyDecay(next, { now: atAge(60 * DAY_MS) });
  assert.equal(again.curiosityState, 'cooling');
  assert.equal(again.downgradedAt, now);
});

test('applyDecay: importance below the floor still reaches dormant', () => {
  const next = applyDecay(curiosity({ importance: 0.79 }), { now: atAge(40 * DAY_MS) });
  assert.equal(next.curiosityState, 'dormant');
});

test('applyDecay: the cooling floor can be turned off or its threshold removed', () => {
  const record = curiosity({ importance: 0.99 });
  const now = atAge(40 * DAY_MS);
  assert.equal(applyDecay(record, { now, coolingFloorEnabled: false }).curiosityState, 'dormant');
  assert.equal(applyDecay(record, { now, coolingFloorThreshold: null }).curiosityState, 'dormant');
  assert.equal(
    applyDecay(record, { now, coolingFloorThreshold: 0.995 }).curiosityState,
    'dormant',
    'a custom threshold above importance lets it decay fully',
  );
});

test('applyDecay: only boolean true enables the cooling floor (undefined keeps the default-on behavior)', () => {
  const record = curiosity({ importance: 0.99 });
  const now = atAge(40 * DAY_MS);
  assert.equal(applyDecay(record, { now }).curiosityState, 'cooling');
  assert.equal(applyDecay(record, { now, coolingFloorEnabled: true }).curiosityState, 'cooling');
  for (const coolingFloorEnabled of [0, 1, '', null, 'true', {}]) {
    assert.equal(
      applyDecay(record, { now, coolingFloorEnabled }).curiosityState,
      'dormant',
      `coolingFloorEnabled=${JSON.stringify(coolingFloorEnabled)} must not enable the floor`,
    );
  }
});

test('applyDecay: throws INVALID for a malformed now', () => {
  assert.throws(
    () => applyDecay(curiosity(), { now: 'nope' }),
    (error) => error instanceof MemoryRuleError && error.code === 'INVALID',
  );
  assert.throws(
    () => applyDecay(curiosity(), {}),
    (error) => error instanceof MemoryRuleError && error.code === 'INVALID',
  );
});

// ---------------------------------------------------------------------------
// applyCuriosityTouch
// ---------------------------------------------------------------------------

test('applyCuriosityTouch: successful self_recall revives to fresh, bumps count/time/kinds', () => {
  const record = staleCuriosity({ curiosityState: 'dormant' });
  const snapshot = structuredClone(record);
  const touch = { via: 'self_recall', success: true, sourceRef: 'turn-88', opKey: 'op-1' };

  const result = applyCuriosityTouch(record, touch, { now: NOW, injectedRecordIds: [] });

  assert.equal(result.applied, true);
  assert.notStrictEqual(result.record, record);
  assert.equal(result.record.curiosityState, 'fresh');
  assert.equal(result.record.lastTouchedAt, NOW);
  assert.equal(result.record.touchCount, 3);
  assert.deepEqual(result.record.touchKinds, ['explore', 'self_recall', 'self_recall']);
  assert.equal(result.record.updatedAt, NOW);
  assert.equal(result.attestation, 'self_report');

  // confidence / importance / evidence and the other strengths stay put.
  assert.equal(result.record.confidence, 0.42);
  assert.equal(result.record.importance, 0.61);
  assert.equal(result.record.storageStrength, 0.37);
  assert.equal(result.record.retrievalStrength, 0.58);
  assert.deepEqual(result.record.evidenceIds, ['ev-1', 'ev-2']);
  assert.equal(result.record.gist, record.gist);
  assert.equal(result.record.herWords, record.herWords);
  assert.equal(result.record.downgradedAt, record.downgradedAt);

  // The attested Touch record carries provider time, never caller time.
  assert.equal(result.touch.at, NOW);
  assert.equal(result.touch.attestation, 'self_report');
  assert.equal(result.touch.via, 'self_recall');
  assert.equal(result.touch.success, true);
  assert.equal(result.touch.sourceRef, 'turn-88');
  assert.equal(result.touch.recordId, 'rec-1');
  assert.equal(result.touch.opKey, 'op-1');

  assert.deepEqual(record, snapshot, 'input record must not be mutated');
  assert.equal(Object.hasOwn(touch, 'at'), false, 'input touch must not gain an at field');
});

test('applyCuriosityTouch: explore with an inquiry in this turn’s context is instrumented', () => {
  const record = staleCuriosity();
  const touch = {
    via: 'explore',
    success: true,
    sourceRef: 'read:inquiry-9',
    opKey: 'op-1',
    inquiryId: 'inq-9',
  };
  const result = applyCuriosityTouch(record, touch, { now: NOW, inquiryIds: ['inq-9'] });

  assert.equal(result.applied, true);
  assert.equal(result.attestation, 'instrumented');
  assert.equal(result.touch.at, NOW);
  assert.equal(result.touch.attestation, 'instrumented');
  assert.equal(result.touch.inquiryId, 'inq-9');
  assert.equal(result.record.curiosityState, 'fresh');
  assert.equal(result.record.touchCount, 3);
  assert.deepEqual(result.record.touchKinds, ['explore', 'self_recall', 'explore']);
  assert.equal(result.record.confidence, record.confidence);
  assert.deepEqual(result.record.evidenceIds, ['ev-1', 'ev-2']);
});

test('applyCuriosityTouch: explore with an evidence id in the context is accepted', () => {
  const record = staleCuriosity();
  const touch = {
    via: 'explore',
    success: true,
    sourceRef: 'read:evidence-7',
    opKey: 'op-1',
    evidenceId: 'ev-7',
  };
  const result = applyCuriosityTouch(record, touch, {
    now: NOW,
    evidenceIds: new Set(['ev-7']),
  });

  assert.equal(result.applied, true);
  assert.equal(result.attestation, 'instrumented');
  assert.equal(result.touch.evidenceId, 'ev-7');
  assert.equal(result.record.curiosityState, 'fresh');
});

test('applyCuriosityTouch: explore with neither inquiryId nor evidenceId is rejected', () => {
  const record = staleCuriosity();
  const before = structuredClone(record);
  const result = applyCuriosityTouch(
    record,
    { via: 'explore', success: true, sourceRef: 'read:17', opKey: 'op-1' },
    { now: NOW, inquiryIds: ['inq-9'], evidenceIds: ['ev-7'] },
  );

  assert.equal(result.applied, false);
  assert.equal(result.code, TOUCH_CODES.EXPLORE_REQUIRES_INQUIRY_OR_EVIDENCE);
  assert.notStrictEqual(result.record, record);
  assert.deepEqual(result.record, before);
  assert.equal(result.record.curiosityState, 'cooling');
  assert.equal(result.record.lastTouchedAt, LAST);
  assert.equal(result.record.touchCount, 2);
  assert.deepEqual(record, before);
});

test('applyCuriosityTouch: explore with an inquiryId outside the context is rejected', () => {
  const record = staleCuriosity();
  const result = applyCuriosityTouch(
    record,
    { via: 'explore', success: true, sourceRef: 'read:17', opKey: 'op-1', inquiryId: 'inq-forged' },
    { now: NOW, inquiryIds: ['inq-9'] },
  );
  assert.equal(result.applied, false);
  assert.equal(result.code, TOUCH_CODES.INQUIRY_NOT_IN_CONTEXT);
  assert.equal(result.record.curiosityState, 'cooling');
  assert.equal(result.record.touchCount, 2);
  assert.equal(result.record.lastTouchedAt, LAST);
});

test('applyCuriosityTouch: explore with an evidenceId outside the context is rejected', () => {
  const record = staleCuriosity();
  const result = applyCuriosityTouch(
    record,
    { via: 'explore', success: true, sourceRef: 'read:17', opKey: 'op-1', evidenceId: 'ev-forged' },
    { now: NOW, evidenceIds: [] },
  );
  assert.equal(result.applied, false);
  assert.equal(result.code, TOUCH_CODES.EVIDENCE_NOT_IN_CONTEXT);
  assert.equal(result.record.curiosityState, 'cooling');
  assert.equal(result.record.touchCount, 2);
});

test('applyCuriosityTouch: explore rejects if any supplied id fails to match the context', () => {
  const record = staleCuriosity();
  const result = applyCuriosityTouch(
    record,
    {
      via: 'explore',
      success: true,
      sourceRef: 'read:17',
      opKey: 'op-1',
      inquiryId: 'inq-9',
      evidenceId: 'ev-forged',
    },
    { now: NOW, inquiryIds: ['inq-9'], evidenceIds: ['ev-7'] },
  );
  assert.equal(result.applied, false);
  assert.equal(result.code, TOUCH_CODES.EVIDENCE_NOT_IN_CONTEXT);
  assert.equal(result.record.curiosityState, 'cooling');
});

test('applyCuriosityTouch: self_recall of a record injected this turn is rejected (INJECTED_THIS_TURN)', () => {
  const record = staleCuriosity();
  const before = structuredClone(record);
  const result = applyCuriosityTouch(
    record,
    { via: 'self_recall', success: true, sourceRef: 'turn-88', opKey: 'op-1' },
    { now: NOW, injectedRecordIds: ['some-other-record', 'rec-1'] },
  );

  assert.equal(result.applied, false);
  assert.equal(result.code, TOUCH_CODES.INJECTED_THIS_TURN);
  assert.equal(result.code, 'INJECTED_THIS_TURN');
  assert.deepEqual(result.record, before);
  assert.equal(result.record.curiosityState, 'cooling');
  assert.equal(result.record.lastTouchedAt, LAST);
  assert.equal(result.record.touchCount, 2);
  assert.deepEqual(result.record.touchKinds, ['explore', 'self_recall']);
});

test('applyCuriosityTouch: injectedRecordIds also accepts a Set', () => {
  const result = applyCuriosityTouch(
    staleCuriosity(),
    { via: 'self_recall', success: true, sourceRef: 'turn-88', opKey: 'op-1' },
    { now: NOW, injectedRecordIds: new Set(['rec-1']) },
  );
  assert.equal(result.applied, false);
  assert.equal(result.code, 'INJECTED_THIS_TURN');
});

test('applyCuriosityTouch: explore is not blocked by the injected list (only self_recall is)', () => {
  const result = applyCuriosityTouch(
    staleCuriosity(),
    { via: 'explore', success: true, sourceRef: 'read:17', opKey: 'op-1', evidenceId: 'ev-7' },
    { now: NOW, injectedRecordIds: ['rec-1'], evidenceIds: ['ev-7'] },
  );
  assert.equal(result.applied, true);
  assert.equal(result.record.curiosityState, 'fresh');
});

test('applyCuriosityTouch: success !== true leaves time, count, kinds and state unchanged', () => {
  for (const success of [false, undefined, null, 0, 1, 'true']) {
    const record = staleCuriosity();
    const before = structuredClone(record);
    const result = applyCuriosityTouch(
      record,
      { via: 'self_recall', success, sourceRef: 'turn-88' },
      { now: NOW },
    );
    assert.equal(result.applied, false, `success=${String(success)}`);
    assert.equal(result.code, TOUCH_CODES.TOUCH_NOT_SUCCESSFUL);
    assert.deepEqual(result.record, before);
    assert.equal(result.record.lastTouchedAt, LAST);
    assert.equal(result.record.curiosityState, 'cooling');
  }
});

test('applyCuriosityTouch: success=true requires a non-blank sourceRef', () => {
  for (const sourceRef of [undefined, null, '', '   ', '\u200B', '\uFEFF', '\u0301', 42, {}]) {
    const result = applyCuriosityTouch(
      staleCuriosity(),
      { via: 'self_recall', success: true, sourceRef },
      { now: NOW },
    );
    assert.equal(result.applied, false);
    assert.equal(result.code, TOUCH_CODES.SOURCE_REF_REQUIRED);
    assert.equal(result.record.curiosityState, 'cooling');
    assert.equal(result.record.touchCount, 2);
  }
});

test('applyCuriosityTouch: success=true requires a non-blank opKey', () => {
  for (const opKey of [undefined, null, '', '   ', '\u200B', '\uFEFF', 42, {}]) {
    const record = staleCuriosity();
    const before = structuredClone(record);
    const touch = { via: 'self_recall', success: true, sourceRef: 'turn-88' };
    if (opKey !== undefined) touch.opKey = opKey;
    const result = applyCuriosityTouch(record, touch, { now: NOW });
    assert.equal(result.applied, false, JSON.stringify(opKey));
    assert.equal(result.code, TOUCH_CODES.OPKEY_REQUIRED);
    assert.deepEqual(result.record, before);
  }

  const explicitUndefined = applyCuriosityTouch(
    staleCuriosity(),
    { via: 'self_recall', success: true, sourceRef: 'turn-88', opKey: undefined },
    { now: NOW },
  );
  assert.equal(explicitUndefined.applied, false);
  assert.equal(explicitUndefined.code, TOUCH_CODES.OPKEY_REQUIRED);
});

test('applyCuriosityTouch: caller-supplied at is rejected even when it equals now', () => {
  const record = staleCuriosity();
  const result = applyCuriosityTouch(
    record,
    { via: 'self_recall', success: true, sourceRef: 'turn-88', at: NOW },
    { now: NOW },
  );
  assert.equal(result.applied, false);
  assert.equal(result.code, TOUCH_CODES.AT_NOT_ACCEPTED);
  assert.equal(result.record.lastTouchedAt, LAST);
  assert.equal(result.record.curiosityState, 'cooling');
  assert.equal(result.record.touchCount, 2);

  const resultFromOptions = applyCuriosityTouch(
    staleCuriosity(),
    { via: 'self_recall', success: true, sourceRef: 'turn-88', opKey: 'op-1' },
    { now: NOW, at: NOW },
  );
  assert.equal(resultFromOptions.applied, false);
  assert.equal(resultFromOptions.code, TOUCH_CODES.AT_NOT_ACCEPTED);
});

test('applyCuriosityTouch: at is rejected even if it is explicitly undefined', () => {
  const result = applyCuriosityTouch(
    staleCuriosity(),
    { via: 'self_recall', success: true, sourceRef: 'turn-88', at: undefined },
    { now: NOW },
  );
  assert.equal(result.applied, false);
  assert.equal(result.code, TOUCH_CODES.AT_NOT_ACCEPTED);
});

test('applyCuriosityTouch: via must be explore or self_recall', () => {
  for (const via of ['reencounter', 'system', 'injected', undefined, null, 'EXPLORE']) {
    const result = applyCuriosityTouch(
      staleCuriosity(),
      { via, success: true, sourceRef: 'turn-88', inquiryId: 'inq-9' },
      { now: NOW, inquiryIds: ['inq-9'] },
    );
    assert.equal(result.applied, false, String(via));
    assert.equal(result.code, TOUCH_CODES.INVALID_TOUCH_VIA);
    assert.equal(result.record.curiosityState, 'cooling');
  }
});

test('applyCuriosityTouch: anchor records never participate in touch', () => {
  const anchor = anchorRecord();
  const before = structuredClone(anchor);
  const result = applyCuriosityTouch(
    anchor,
    { via: 'self_recall', success: true, sourceRef: 'turn-88', opKey: 'op-1' },
    { now: NOW },
  );
  assert.equal(result.applied, false);
  assert.equal(result.code, TOUCH_CODES.NOT_CURIOSITY);
  assert.deepEqual(result.record, before);
  assert.equal(result.record.touchCount, 0);
  assert.equal(result.record.curiosityState, 'fresh');
  assert.deepEqual(anchor, before);
});

test('applyCuriosityTouch: only active/provisional records accept touch', () => {
  for (const state of ['disputed', 'expired', 'forgotten', 'retracted', 'superseded', 'archived']) {
    const record = staleCuriosity({ state });
    const before = structuredClone(record);
    const result = applyCuriosityTouch(
      record,
      { via: 'self_recall', success: true, sourceRef: 'turn-88', opKey: 'op-1' },
      { now: NOW },
    );
    assert.equal(result.applied, false, state);
    assert.equal(result.code, TOUCH_CODES.RECORD_NOT_TOUCHABLE);
    assert.deepEqual(result.record, before);
  }
  // active and provisional both work.
  for (const state of ['active', 'provisional']) {
    const result = applyCuriosityTouch(
      staleCuriosity({ state }),
      { via: 'self_recall', success: true, sourceRef: 'turn-88', opKey: 'op-1' },
      { now: NOW },
    );
    assert.equal(result.applied, true, state);
  }
});

test('regression: touch rejects missing/null/blank/non-string record state (even when curiosityState is dormant)', () => {
  for (const state of [undefined, null, '', '   ', 1, true, {}, 'archived', 'dormant', 'answered', 'ACTIVE']) {
    const record = { ...staleCuriosity({ curiosityState: 'dormant' }), state };
    const before = structuredClone(record);
    const result = applyCuriosityTouch(
      record,
      { via: 'self_recall', success: true, sourceRef: 'turn-88', opKey: 'op-1' },
      { now: NOW },
    );
    assert.equal(result.applied, false, `state=${JSON.stringify(state)}`);
    assert.equal(result.code, TOUCH_CODES.RECORD_NOT_TOUCHABLE);
    assert.deepEqual(result.record, before);
    assert.equal(result.record.curiosityState, 'dormant');
    assert.equal(result.record.lastTouchedAt, LAST);
    assert.equal(result.record.touchCount, 2);
  }
});

test('applyCuriosityTouch: later touches append to touchKinds and increment touchCount', () => {
  const first = applyCuriosityTouch(
    staleCuriosity(),
    { via: 'self_recall', success: true, sourceRef: 'turn-88', opKey: 'op-1' },
    { now: NOW },
  );
  assert.equal(first.record.touchCount, 3);
  assert.deepEqual(first.record.touchKinds, ['explore', 'self_recall', 'self_recall']);

  const later = '2026-03-16T00:00:00.000Z';
  const second = applyCuriosityTouch(
    first.record,
    { via: 'explore', success: true, sourceRef: 'read:ev-7', opKey: 'op-1', evidenceId: 'ev-7' },
    { now: later, evidenceIds: ['ev-7'] },
  );
  assert.equal(second.applied, true);
  assert.equal(second.record.touchCount, 4);
  assert.deepEqual(second.record.touchKinds, ['explore', 'self_recall', 'self_recall', 'explore']);
  assert.equal(second.record.lastTouchedAt, later);
  assert.equal(second.record.curiosityState, 'fresh');
  // The first result's record is not mutated by the second touch.
  assert.equal(first.record.touchCount, 3);
  assert.equal(first.record.lastTouchedAt, NOW);
});

test('applyDecay / applyCuriosityTouch: returned records deep-copy mutable arrays and never alias the input', () => {
  const base = staleCuriosity();
  const before = structuredClone(base);

  const unchanged = applyDecay(base, { now: LAST });
  assert.notStrictEqual(unchanged, base);
  assert.notStrictEqual(unchanged.evidenceIds, base.evidenceIds);
  assert.notStrictEqual(unchanged.touchKinds, base.touchKinds);
  assert.deepEqual(unchanged, base);

  const decayed = applyDecay(base, { now: NOW });
  assert.equal(decayed.curiosityState, 'dormant');
  assert.notStrictEqual(decayed.evidenceIds, base.evidenceIds);
  assert.notStrictEqual(decayed.touchKinds, base.touchKinds);
  decayed.evidenceIds.push('mutated-ev');
  decayed.touchKinds.push('mutated-kind');
  assert.deepEqual(base, before);

  const rejected = applyCuriosityTouch(
    base,
    { via: 'self_recall', success: true, sourceRef: 'turn-88', opKey: 'op-1' },
    { now: NOW, injectedRecordIds: ['rec-1'] },
  );
  assert.equal(rejected.applied, false);
  assert.notStrictEqual(rejected.record.evidenceIds, base.evidenceIds);
  assert.notStrictEqual(rejected.record.touchKinds, base.touchKinds);
  rejected.record.evidenceIds.push('mutated-rejected');
  assert.deepEqual(base, before);

  const accepted = applyCuriosityTouch(
    base,
    { via: 'self_recall', success: true, sourceRef: 'turn-88', opKey: 'op-1' },
    { now: NOW },
  );
  assert.equal(accepted.applied, true);
  assert.notStrictEqual(accepted.record.evidenceIds, base.evidenceIds);
  assert.notStrictEqual(accepted.record.touchKinds, base.touchKinds);
  accepted.record.evidenceIds.push('mutated-accepted');
  accepted.record.touchKinds.push('mutated-accepted');
  assert.deepEqual(base, before);
});

test('applyCuriosityTouch: provider now is required and must be valid', () => {
  assert.throws(
    () =>
      applyCuriosityTouch(
        staleCuriosity(),
        { via: 'self_recall', success: true, sourceRef: 'turn-88', opKey: 'op-1' },
        {},
      ),
    (error) => error instanceof MemoryRuleError && error.code === 'INVALID',
  );
  assert.throws(
    () =>
      applyCuriosityTouch(
        staleCuriosity(),
        { via: 'self_recall', success: true, sourceRef: 'turn-88', opKey: 'op-1' },
        { now: 'yesterday' },
      ),
    (error) => error instanceof MemoryRuleError && error.code === 'INVALID',
  );
});

// ---------------------------------------------------------------------------
// newCuriosityRecord helper
// ---------------------------------------------------------------------------

test('newCuriosityRecord starts fresh with zero touches, no confidence bump and a write-time clock', () => {
  const record = curiosity({ importance: 0.77 });
  assert.equal(record.entry, 'curiosity');
  assert.equal(record.curiosityState, 'fresh');
  assert.equal(record.lastTouchedAt, LAST);
  assert.equal(record.createdAt, LAST);
  assert.equal(record.updatedAt, LAST);
  assert.equal(record.validFrom, LAST);
  assert.equal(record.validTo, null);
  assert.equal(record.expiresAt, null);
  assert.equal(record.touchCount, 0);
  assert.deepEqual(record.touchKinds, []);
  assert.equal(record.downgradedAt, null);
  assert.equal(record.state, 'provisional');
  assert.equal(record.confidence, 0.3);
  assert.equal(record.importance, 0.77);
  assert.equal(record.scope, 'owner:desk');
});

test('newCuriosityRecord copies evidenceIds and accepts explicit validFrom overrides', () => {
  const inputEvidence = ['ev-1'];
  const record = curiosity({ evidenceIds: inputEvidence });
  assert.deepEqual(record.evidenceIds, ['ev-1']);
  assert.notStrictEqual(record.evidenceIds, inputEvidence);
  record.evidenceIds.push('mutated');
  assert.deepEqual(inputEvidence, ['ev-1']);

  const otherTime = '2027-01-01T00:00:00.000Z';
  assert.equal(curiosity({ validFrom: otherTime }).validFrom, otherTime);
});

test('newCuriosityRecord refuses blank or invisible-only herWords', () => {
  for (const herWords of ['', '   ', '\u200B', '\uFEFF', '\u0301', '\u00A0']) {
    assert.throws(
      () => newCuriosityRecord({ id: 'rec-x', now: LAST, gist: 'g', herWords }),
      (error) => error instanceof MemoryRuleError && error.code === 'NO_HER_WORDS',
      JSON.stringify(herWords),
    );
  }
});
