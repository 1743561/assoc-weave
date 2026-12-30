import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DAY_MS,
  X08_DEFAULT_SHORT_WINDOW_DAYS,
  dateOfMs,
  diaryCutoffDate,
  filterDiaryItemsInWindow,
  filterItemsInWindow,
  latestEpochMs,
  toEpochMs,
  windowCutoffMs,
} from '../src/services/x08-short-sampling.mjs';

const T0 = Date.parse('2027-03-10T12:00:00.000Z');

test('x08 short sampling: epoch parsing / cutoff / latest anchor are deterministic and strict', () => {
  assert.equal(X08_DEFAULT_SHORT_WINDOW_DAYS, 7);
  assert.equal(toEpochMs(T0), T0);
  assert.equal(toEpochMs(new Date(T0)), T0);
  assert.equal(toEpochMs('2027-03-10T12:00:00.000Z'), T0);
  assert.equal(toEpochMs('not-a-time'), null);
  assert.equal(toEpochMs(null), null);
  assert.equal(windowCutoffMs(T0, 7), T0 - 7 * DAY_MS);
  assert.throws(() => windowCutoffMs(NaN, 7), TypeError);
  assert.throws(() => windowCutoffMs(T0, 0), RangeError);
  assert.throws(() => windowCutoffMs(T0, 1.5), RangeError);

  const items = [
    { id: 'a', at: '2027-03-01T00:00:00.000Z' },
    { id: 'bad', at: 'nope' },
    { id: 'b', at: '2027-03-10T12:00:00.000Z' },
    { id: 'c', at: '2027-03-09T00:00:00.000Z' },
  ];
  assert.equal(latestEpochMs(items, (item) => item.at), T0);
  assert.equal(latestEpochMs([{ at: 'bad' }], (item) => item.at), null);
  assert.throws(() => latestEpochMs('nope', (item) => item.at), TypeError);
});

test('x08 short sampling: filterItemsInWindow returns only trailing window items (inclusive bounds) without mutating input', () => {
  const items = [
    { id: 'old', at: new Date(T0 - 8 * DAY_MS).toISOString() },
    { id: 'edge', at: new Date(T0 - 7 * DAY_MS).toISOString() },
    { id: 'recent', at: new Date(T0 - DAY_MS).toISOString() },
    { id: 'latest', at: new Date(T0).toISOString() },
    { id: 'future', at: new Date(T0 + 1).toISOString() },
    { id: 'bad', at: 'not-a-time' },
  ];
  const snapshot = structuredClone(items);
  const out = filterItemsInWindow(items, (item) => item.at, { windowDays: 7, anchorMs: T0 });
  assert.deepEqual(items, snapshot);
  assert.equal(out.anchorMs, T0);
  assert.equal(out.cutoffMs, T0 - 7 * DAY_MS);
  assert.deepEqual(out.items.map((item) => item.id), ['edge', 'recent', 'latest']);
  assert.deepEqual(out.stats, { total: 6, inWindow: 3, older: 1, future: 1, invalid: 1 });

  // Explicit anchor older than the latest item: latest becomes "future".
  const earlier = filterItemsInWindow(items, (item) => item.at, {
    windowDays: 7, anchorMs: T0 - 2 * DAY_MS,
  });
  assert.deepEqual(earlier.items.map((item) => item.id), ['old', 'edge']);
  assert.equal(earlier.stats.future, 3);

  // Empty/invalid input yields an empty window, never an invented anchor.
  const empty = filterItemsInWindow([{ id: 'x', at: 'bad' }], (item) => item.at, { windowDays: 7 });
  assert.equal(empty.anchorMs, null);
  assert.deepEqual(empty.items, []);
  assert.equal(empty.stats.invalid, 1);
});

test('x08 short sampling: diary window uses inclusive calendar dates ending at latest diary date', () => {
  assert.equal(diaryCutoffDate('2027-03-10', 7), '2027-03-04');
  assert.equal(diaryCutoffDate('2027-03-10', 1), '2027-03-10');
  assert.equal(dateOfMs(Date.parse('2027-03-10T23:59:59.000Z')), '2027-03-10');
  assert.throws(() => diaryCutoffDate('2027/03/10', 7), TypeError);
  assert.throws(() => diaryCutoffDate('2027-03-10', 0), RangeError);

  const items = [
    { id: 'old', diaryDate: '2027-03-03' },
    { id: 'edge', diaryDate: '2027-03-04' },
    { id: 'mid', diaryDate: '2027-03-07' },
    { id: 'latest', diaryDate: '2027-03-10' },
    { id: 'undated', diaryDate: null },
  ];
  const out = filterDiaryItemsInWindow(items, { windowDays: 7 });
  assert.equal(out.anchorDate, '2027-03-10');
  assert.equal(out.cutoffDate, '2027-03-04');
  assert.deepEqual(out.items.map((item) => item.id), ['edge', 'mid', 'latest']);
  assert.deepEqual(out.stats, { total: 5, inWindow: 3, older: 1, future: 0, invalid: 1 });

  const explicit = filterDiaryItemsInWindow(items, { windowDays: 3, anchorDate: '2027-03-08' });
  assert.equal(explicit.cutoffDate, '2027-03-06');
  assert.deepEqual(explicit.items.map((item) => item.id), ['mid']);
  assert.equal(explicit.stats.future, 1);

  const none = filterDiaryItemsInWindow([{ id: 'u', diaryDate: null }], { windowDays: 7 });
  assert.equal(none.anchorDate, null);
  assert.deepEqual(none.items, []);
});
