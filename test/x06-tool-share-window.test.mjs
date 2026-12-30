import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createTelemetryCollector,
  summarizeTelemetry,
  TELEMETRY_TOOL_SHARE_DAY_CAP,
  TELEMETRY_TOOL_SHARE_WINDOW_DAYS,
} from '../src/telemetry/collector.mjs';

const NOW = '2027-04-10T12:00:00.000Z';
const at = (day, hour = 8) => `2027-04-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00.000Z`;

let routeSeq = 0;
function route(collector, day, mode, extra = {}) {
  routeSeq += 1;
  const ok = collector.emit({ metric: 'mode_route', at: at(day), mode, turnId: `turn-${routeSeq}`, ...extra });
  assert.equal(ok, true, JSON.stringify({ day, mode, extra }));
}

test('X-06 tool_share: 7-day UTC rolling window is separate from lifetime totals', () => {
  const collector = createTelemetryCollector({ now: () => NOW });
  // 2027-04-04 .. 2027-04-10 is the 7-day window for NOW (inclusive).
  route(collector, 1, 'task'); // outside window, inside lifetime
  route(collector, 3, 'companion'); // 04-03: outside window
  route(collector, 4, 'task'); // window start boundary: included
  route(collector, 4, 'companion');
  route(collector, 7, 'mixed');
  route(collector, 10, 'task');
  // Excluded from BOTH views: explicit user request, or not self-initiated.
  route(collector, 5, 'task', { userRequested: true });
  route(collector, 6, 'companion', { selfInitiated: false });
  route(collector, 9, 'task', { userRequested: true, selfInitiated: false });

  const snap = collector.snapshot();
  const share = snap.summary.toolShare;
  assert.equal(TELEMETRY_TOOL_SHARE_WINDOW_DAYS, 7);
  assert.equal(share.windowDays, 7);
  // lifetime: days 1,3,4,4,7,10 => 6 self-initiated valid routes
  assert.equal(share.total, 6);
  assert.equal(share.task, 3);
  assert.equal(share.companion, 2);
  assert.equal(share.mixed, 1);
  assert.equal(share.descriptiveOnly, true);
  assert.equal(share.target, 0.33);
  // window7d: days 4,4,7,10 => 4 routes
  assert.deepEqual(share.window7d, {
    total: 4,
    task: 2,
    companion: 1,
    mixed: 1,
    taskShare: 0.5,
    target: 0.33,
    descriptiveOnly: true,
  });
  // window summary recomputes the same 7d view from the ring events + generatedAt.
  assert.deepEqual(snap.window.summary.toolShare.window7d, share.window7d);
});

test('X-06 tool_share: window anchor comes from passed now; fallback is the latest event day; empty stays null', () => {
  const collector = createTelemetryCollector({ now: () => NOW });
  route(collector, 2, 'task');
  route(collector, 9, 'companion');
  // With NOW=04-10: window 04-04..04-10 => only 04-09 companion.
  let snap = collector.snapshot();
  assert.equal(snap.summary.toolShare.window7d.total, 1);
  assert.equal(snap.summary.toolShare.window7d.companion, 1);
  assert.equal(snap.summary.toolShare.window7d.taskShare, 0);

  // summarizeTelemetry with explicit now.
  const events = snap.events;
  const withNow = summarizeTelemetry(events, '2027-04-12T00:00:00.000Z');
  assert.equal(withNow.toolShare.window7d.total, 1, '04-02 and 04-09 both inside 04-06..04-12? 04-09 only');
  // Without now: anchor = latest event day (04-09) => window 04-03..04-09 => only 04-09.
  const noNow = summarizeTelemetry(events);
  assert.equal(noNow.toolShare.window7d.total, 1);
  assert.equal(noNow.toolShare.window7d.companion, 1);

  const empty = createTelemetryCollector({ now: () => NOW });
  const emptySnap = empty.snapshot();
  assert.equal(emptySnap.summary.toolShare, null);
  assert.equal(summarizeTelemetry([], NOW).toolShare, null);
});

test('X-06 tool_share: day buckets are bounded and invalid/empty day labels stay out of the window', () => {
  const collector = createTelemetryCollector({ now: () => NOW });
  assert.ok(TELEMETRY_TOOL_SHARE_DAY_CAP >= TELEMETRY_TOOL_SHARE_WINDOW_DAYS);
  // 45 distinct days: bucket cap 31 should keep the latest 31 days; window counts only the last 7.
  for (let d = 1; d <= 31; d += 1) {
    const ok = collector.emit({ metric: 'mode_route', at: at(d), mode: d % 2 === 0 ? 'task' : 'companion', turnId: `turn-cap-${d}` });
    assert.equal(ok, true);
  }
  const more = ['2027-05-01T08:00:00.000Z', '2027-05-02T08:00:00.000Z', '2027-05-03T08:00:00.000Z'];
  for (let i = 0; i < more.length; i += 1) {
    assert.equal(collector.emit({ metric: 'mode_route', at: more[i], mode: 'task', turnId: `turn-cap-may-${i}` }), true);
  }
  const snap = collector.snapshot();
  // 31 kept days max; lifetime counts still count every accepted event (34), day buckets only bound the window map.
  assert.equal(snap.summary.toolShare.total, 34);
  // NOW is 2027-04-10; latest bucket is 2027-05-03 but window anchored to NOW => 04-04..04-10 => 7 days (04-04..04-10).
  assert.equal(snap.summary.toolShare.window7d.total, 7);
  assert.equal(snap.summary.toolShare.window7d.task, 4); // even days 04-04,06,08,10
  assert.equal(snap.summary.toolShare.window7d.companion, 3); // odd days 04-05,07,09

  // Events without a parsable at cannot be emitted (validator requires ISO at), so bad days never enter.
  assert.equal(collector.emit({ metric: 'mode_route', at: 'not-a-date', mode: 'task', turnId: 'turn-bad' }), false);
});
