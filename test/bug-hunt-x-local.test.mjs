/**
 * Independent bug hunt for the X-01 / X-07 / M0-05 changes (2026-12-27).
 *
 * Scope: anchor pin/unpin + safety notice (X-01), the in-memory metrics
 * collector/wiring (X-07), and the M0-05 release/dispose gate.
 *
 * These are pre-fix repros: every assertion encodes the behaviour the new
 * code/comments claim. They are expected to fail on the current source.
 * Only this file and design/bug-hunt-x-local.md are new.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { createTelemetryCollector } from '../src/telemetry/collector.mjs';

const OWNER = 'owner:desk';
const SESSION = 'bh-xlocal-desk';
const T0 = '2027-04-01T09:00:00.000Z';
const scope = { sessionId: SESSION, context: { channelId: OWNER } };
const REVIEW_AT = '2027-05-01T00:00:00.000Z';

let seq = 0;
const next = (prefix) => `${prefix}-${++seq}`;

function makeDescriptor() {
  const ledger = [{ id: SESSION, context: { channelId: OWNER } }];
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:bh-xlocal',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'bh-xlocal-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => true,
    isPaused: () => false,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => id === SESSION,
    sessions: () => ledger,
    requestConnection: () => ({ ok: true, pending: true, requestId: 'bh-xlocal-request' }),
    transferStatus: () => null,
    sessionContext: () => ({ channelId: OWNER }),
    beforeMemoryStep: () => ({ channelId: OWNER }),
    contextForStep: (payload) => ({
      channelId: OWNER,
      projection: payload?.projection ?? null,
    }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
}

function makeWorld(t, providerOptions = {}) {
  const repo = new Repository(openDb(':memory:'), { now: () => T0 });
  t.after(() => repo.close());
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => T0,
    ...providerOptions,
  });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(makeDescriptor());
  assert.equal(handle.bindSession(SESSION, { channelId: OWNER }).ok, true);
  return { repo, provider, handle };
}

function openQuestion(handle, opKey) {
  const opened = handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey,
      herWords: '渡鸦真的记得住人脸吗？我想知道能记多久。',
      whyInteresting: '我想知道渡鸦能记多久',
      gap: { known: ['渡鸦会认人'], missing: '能记多久', guesses: ['也许几个月'] },
      whyNow: '这一轮她自己问起',
    },
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  return opened.questionId;
}

function seedRecord(handle) {
  const questionId = openQuestion(handle, next('bh-open'));
  const appraised = handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: {
      opKey: next('bh-appraise'),
      questionId,
      herWords: '原来能记好几年，不过实验只有 12 只鸟',
      curious: true,
      decision: 'commit',
      candidate: { kind: 'semantic', gist: '渡鸦能记住人脸，实验记录持续数年' },
    },
  });
  assert.equal(appraised.ok, true, JSON.stringify(appraised));
  return appraised.recordId;
}

function projectionPayload(turnId) {
  return {
    ...scope,
    query: '渡鸦',
    mode: 'companion',
    projection: { turnId, sections: [], context: [] },
  };
}

function writeSafetyAnchor(handle, opKey, gist = '安全提示：楼梯第三级踏板松了，上楼别踩空') {
  return handle.write({
    ...scope,
    action: 'record_anchor',
    request: {
      opKey,
      anchorKind: 'safety',
      gist,
      anchorSourceRef: `owner-msg:${opKey}`,
      ownerConfirmed: true,
      reviewAt: REVIEW_AT,
    },
  });
}

// ---------------------------------------------------------------------------
// M0-05: authorization is checked before an await but never again afterwards.
// ---------------------------------------------------------------------------

test('BH-XLOCAL-01 (M0-05, 中): in-flight projectForStep still returns clues after releaseSession', async (t) => {
  const { handle } = makeWorld(t);
  seedRecord(handle);

  // Warm the lazily-loaded recall port so the next recall is synchronous and
  // the projection's own `await` is the only suspension point.
  const warm = await handle.internal.projectForStep(projectionPayload('bh-warm'));
  assert.equal(warm.ok, true, JSON.stringify(warm));
  assert.ok(warm.clues.length >= 1);

  const pending = handle.internal.projectForStep(projectionPayload('bh-late'));
  assert.deepEqual(handle.releaseSession(SESSION), { released: true });
  const out = await pending;

  // A released session must not receive projection text, and release must win.
  assert.equal(out.ok, false, 'released session received an ok projection');
  assert.equal(out.text, '', 'released session received injection text');
  assert.deepEqual(out.clues, [], 'released session received clues');
  assert.equal(handle.__debug().projection.sessions, 0, 'projection state resurrected after release');
});

test('BH-XLOCAL-02 (M0-05, 中): in-flight projectForStep still returns hints after dispose', async (t) => {
  const { handle } = makeWorld(t);
  seedRecord(handle);
  const warm = await handle.internal.projectForStep(projectionPayload('bh-warm-d'));
  assert.equal(warm.ok, true, JSON.stringify(warm));

  const pending = handle.internal.projectForStep(projectionPayload('bh-late-d'));
  handle.dispose();
  const out = await pending;

  assert.equal(handle.__debug().disposed, true);
  assert.equal(out.ok, false, 'disposed handle returned an ok projection');
  assert.equal(out.text, '', 'disposed handle returned injection text');
  assert.equal(handle.__debug().projection.sessions, 0, 'projection state resurrected after dispose');
});

test('BH-XLOCAL-03 (M0-05, 中): in-flight recall from an async port resolves after releaseSession', async (t) => {
  let resolveRecall;
  const recallPort = {
    recall: () => new Promise((resolve) => { resolveRecall = resolve; }),
    read: () => null,
  };
  const { handle } = makeWorld(t, { recallPort });

  const pending = handle.recall({ ...scope, query: 'q' });
  assert.equal(typeof pending.then, 'function');
  assert.deepEqual(handle.releaseSession(SESSION), { released: true });
  resolveRecall({
    ok: true,
    hits: [{ record: { id: 'secret-rec' }, matchedWhy: 'x' }],
    gaps: [],
    files: [],
    errors: [],
  });
  const out = await pending;

  assert.equal(out.ok, false, 'released session received recall hits');
  assert.deepEqual(out.hits, [], 'released session received recall hits');
});

test('BH-XLOCAL-04 (M0-05, 中): in-flight read from an async port resolves after dispose', async (t) => {
  let resolveRead;
  const recallPort = {
    recall: () => ({ ok: true, hits: [], gaps: [], files: [], errors: [] }),
    read: () => new Promise((resolve) => { resolveRead = resolve; }),
  };
  const { handle } = makeWorld(t, { recallPort });

  const pending = handle.read({ ...scope, id: 'bh-record-1' });
  assert.equal(typeof pending.then, 'function');
  handle.dispose();
  resolveRead({ ref: { id: 'bh-record-1' }, body: '需要藏起来的正文', title: 't' });
  const out = await pending;

  assert.equal(out, null, 'disposed handle still returned the record body');
});

// ---------------------------------------------------------------------------
// X-01: stale/contradictory safety-notice state after revoke.
// ---------------------------------------------------------------------------

test('BH-XLOCAL-05 (X-01, 低): replaying a pre-revoke ack opKey returns status=acknowledged for a revoked notice', (t) => {
  const { handle } = makeWorld(t);
  const created = writeSafetyAnchor(handle, 'bh-safety-ack-replay');
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.ok(created.safetyNotice);
  const id = created.recordId;

  const acked = handle.internal.anchor.acknowledgeSafetyNotice({
    ...scope, opKey: 'bh-ack-replay', noticeId: id,
  });
  assert.equal(acked.ok, true, JSON.stringify(acked));
  const revoked = handle.internal.anchor.revokeSafetyNotice({
    ...scope, opKey: 'bh-revoke-replay', noticeId: id,
  });
  assert.equal(revoked.ok, true, JSON.stringify(revoked));

  const replay = handle.internal.anchor.acknowledgeSafetyNotice({
    ...scope, opKey: 'bh-ack-replay', noticeId: id,
  });
  // The old receipt must not overrule the current, revoked notice state.
  assert.equal(replay.status, replay.notice?.status, 'top-level status disagrees with notice.status');
  assert.notEqual(replay.status, 'acknowledged', 'revoked notice replay still claims acknowledged');
});

test('BH-XLOCAL-06 (X-01, 低): revoked/acknowledged safety notice message still says "请主人确认 / 可撤销"', (t) => {
  const { handle } = makeWorld(t);
  const created = writeSafetyAnchor(handle, 'bh-safety-message');
  assert.equal(created.ok, true, JSON.stringify(created));
  const id = created.recordId;
  handle.internal.anchor.revokeSafetyNotice({ ...scope, opKey: 'bh-revoke-message', noticeId: id });

  const listed = handle.internal.anchor.listSafetyNotices(scope);
  assert.equal(listed.ok, true, JSON.stringify(listed));
  const notice = listed.notices.find((row) => row.recordId === id);
  assert.ok(notice);
  assert.equal(notice.status, 'revoked');
  assert.equal(notice.canRevoke, false);
  assert.equal(notice.message.includes('请主人确认'), false, 'revoked notice still asks the owner to confirm');
  assert.equal(notice.message.includes('可撤销'), false, 'revoked notice still offers revoke');

  // The same stale message is also returned for an acknowledged notice.
  const created2 = writeSafetyAnchor(handle, 'bh-safety-message-2');
  assert.equal(created2.ok, true);
  handle.internal.anchor.acknowledgeSafetyNotice({
    ...scope, opKey: 'bh-ack-message-2', noticeId: created2.recordId,
  });
  const noticed2 = handle.internal.anchor.listSafetyNotices(scope).notices
    .find((row) => row.recordId === created2.recordId);
  assert.equal(noticed2.status, 'acknowledged');
  assert.equal(noticed2.message.includes('请主人确认'), false, 'acknowledged notice still asks for confirmation');
});

// ---------------------------------------------------------------------------
// X-07: event loss / mislabels / counter drift.
// ---------------------------------------------------------------------------

test('BH-XLOCAL-07 (X-07, 低): a valid write with a non-ASCII opKey is dropped from write_gate telemetry', (t) => {
  const { handle } = makeWorld(t);
  const questionId = openQuestion(handle, next('bh-open-ascii'));
  const appraised = handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: {
      opKey: '中文 opKey 带空格',
      questionId,
      herWords: '原来能记好几年',
      curious: true,
      decision: 'commit',
      candidate: { kind: 'semantic', gist: '渡鸦能记住人脸' },
    },
  });
  assert.equal(appraised.ok, true, JSON.stringify(appraised));

  const snap = handle.internal.metrics(scope);
  assert.equal(snap.ok, true, JSON.stringify(snap));
  assert.equal(snap.counters.invalid, 0, 'a legitimate write produced an invalid telemetry event');
  assert.equal(snap.summary.writeGate.denominator, 1, 'the passed write is missing from the gate denominator');
  assert.equal(snap.counts.write_gate_attempt, 1, 'the passed write emitted no write_gate_attempt');
});

test('BH-XLOCAL-08 (X-07, 低): a sensitive anchor held as a pending card is recorded as anchor "passed"', (t) => {
  const { handle } = makeWorld(t);
  const res = writeSafetyAnchor(handle, 'bh-sensitive-anchor', '对花生严重过敏，吃到会休克');
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.pending, true, 'fixture must hit the sensitive-card pending path');
  assert.equal(res.recordId, undefined, 'a pending card must not create a record');

  const snap = handle.internal.metrics(scope);
  const anchorEvents = snap.events.filter(
    (event) => event.metric === 'write_gate_attempt' && event.entry === 'anchor',
  );
  assert.equal(anchorEvents.length, 1, 'no anchor event emitted');
  assert.notEqual(anchorEvents[0].outcome, 'passed', 'a pending sensitive anchor is labelled passed');
});

test('BH-XLOCAL-09 (X-07, 低): per-metric counts are lifetime totals while summary is the 500-event window', () => {
  const collector = createTelemetryCollector({ now: () => T0, maxEvents: 2 });
  for (const recordId of ['bh-r-1', 'bh-r-2', 'bh-r-3']) {
    assert.equal(collector.emit({
      metric: 'write_gate_attempt', recordId, entry: 'curiosity', outcome: 'passed',
    }), true);
  }
  const snap = collector.snapshot();
  assert.equal(snap.counters.evicted, 1);
  assert.equal(snap.counts.write_gate_attempt, snap.summary.eventCounts.write_gate_attempt,
    'snap.counts is a lifetime total but the summary is window-only');
  assert.equal(snap.summary.writeGate.denominator, 3,
    'the evicted event is still counted in counts but not in the denominator');
});
