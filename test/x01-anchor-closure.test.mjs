/**
 * X-01 closure: anchor pin/unpin via the fish `update` contract + the
 * provider-private anchor surface, and the safety-anchor notice (immediate
 * notice content -> acknowledge -> revoke). Real file SQLite via the m1-exit
 * harness (fixed time, os.tmpdir, cleaned up); no real fish data is touched.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  M1_EXIT_NOW as NOW,
  M1_EXIT_OWNER as OWNER,
  M1_EXIT_SESSION as SESSION,
  makeExitTempDir,
  openExitHarness,
  removeExitTempDir,
} from '../scripts/m1-exit-harness.mjs';
import { CONTROL_AUDIT } from '../src/services/control-service.mjs';

const SCOPE = { sessionId: SESSION, context: { channelId: OWNER } };
const REVIEW_AT = '2027-01-26T04:00:00.000Z';
const SAFETY_GIST = '楼梯第三级踏板松了，上楼别踩空';
const SAFETY_SOURCE = 'owner-msg:x01-safety';

function pinRequest(overrides = {}) {
  return {
    opKey: 'x01-anchor-create',
    anchorKind: 'preference',
    gist: '周末上午不要提醒我开会',
    anchorSourceRef: 'owner-msg:x01-pin',
    ownerConfirmed: true,
    reviewAt: REVIEW_AT,
    ...overrides,
  };
}

function safetyRequest(overrides = {}) {
  return {
    opKey: 'x01-safety-create',
    anchorKind: 'safety',
    gist: SAFETY_GIST,
    anchorSourceRef: SAFETY_SOURCE,
    ownerConfirmed: true,
    reviewAt: REVIEW_AT,
    ...overrides,
  };
}

function openTemp(t) {
  const { dir, databasePath } = makeExitTempDir();
  const box = { dir, databasePath, harness: openExitHarness(databasePath) };
  t.after(() => {
    try { box.harness.provider.close(); } catch { /* already closed */ }
    try { box.harness.repo.close(); } catch { /* already closed */ }
    removeExitTempDir(dir);
  });
  return box;
}

test('X-01: handle.update anchor pin/unpin is owner-gated, audited, opKey-deduped and survives reopen', (t) => {
  const box = openTemp(t);
  let harness = box.harness;

  const created = harness.handle.write({
    ...SCOPE, action: 'record_anchor', request: pinRequest(),
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  const recordId = created.recordId;
  assert.equal(harness.repo.getRecord(recordId).pinned, false);
  assert.equal(harness.repo.findTouches({}).length, 0);

  // A forged owner context / an unknown session must not pin anything.
  const forgedContext = harness.handle.update({
    sessionId: 'group-1', context: { channelId: OWNER },
    opKey: 'x01-pin-forged-context', recordId, pinned: true,
  });
  assert.equal(forgedContext.ok, false);
  assert.equal(forgedContext.code, 'NOT_OWNER');
  const unknownSession = harness.handle.update({
    sessionId: 'not-a-bound-session', context: { channelId: OWNER },
    opKey: 'x01-pin-unknown-session', recordId, pinned: true,
  });
  assert.equal(unknownSession.ok, false);
  assert.equal(unknownSession.code, 'NOT_OWNER');
  assert.equal(harness.repo.getRecord(recordId).pinned, false);
  assert.equal(harness.repo.findAudits({ action: CONTROL_AUDIT.RECORD_PINNED }).length, 0);

  // The fish contract `update` with pinned:boolean is the documented
  // "pin/unpin 走 pinned / update" surface.
  const pinned = harness.handle.update({
    ...SCOPE, opKey: 'x01-pin-1', recordId, pinned: true,
  });
  assert.equal(pinned.ok, true, JSON.stringify(pinned));
  assert.equal(pinned.changed, true);
  assert.equal(pinned.record.pinned, true);
  assert.equal(harness.repo.getRecord(recordId).pinned, true);
  assert.equal(harness.repo.findAudits({ action: CONTROL_AUDIT.RECORD_PINNED }).length, 1);

  // Same opKey + payload replays; no second audit / update.
  const replay = harness.handle.update({
    ...SCOPE, opKey: 'x01-pin-1', recordId, pinned: true,
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.recordId, recordId);
  assert.equal(harness.repo.findAudits({ action: CONTROL_AUDIT.RECORD_PINNED }).length, 1);

  // An update that is neither pin nor unpin stays a structured refusal.
  const unsupported = harness.handle.update({
    ...SCOPE, opKey: 'x01-update-unsupported', recordId, gist: 'ignored',
  });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.code, 'INVALID');

  // Unpin via the action form, then pin through the provider-private surface.
  const unpinned = harness.handle.update({
    ...SCOPE, action: 'unpin', opKey: 'x01-unpin-1', recordId,
  });
  assert.equal(unpinned.ok, true);
  assert.equal(unpinned.record.pinned, false);
  const viaInternal = harness.handle.internal.anchor.pin({
    ...SCOPE, opKey: 'x01-pin-2', recordId,
  });
  assert.equal(viaInternal.ok, true);
  assert.equal(viaInternal.record.pinned, true);

  // Close/reopen the same file DB: the pinned state and its audit survive.
  harness.provider.close();
  harness.repo.close();
  harness = openExitHarness(box.databasePath);
  box.harness = harness;
  assert.equal(harness.repo.getRecord(recordId).pinned, true);
  assert.equal(harness.handle.internal.control.get({ ...SCOPE, id: recordId }).record.pinned, true);
  assert.equal(harness.repo.findAudits({ action: CONTROL_AUDIT.RECORD_PINNED }).length, 2);

  // Unpin after reopen and verify that too is durable.
  const afterReopenUnpin = harness.handle.update({
    ...SCOPE, opKey: 'x01-unpin-2', recordId, pinned: false,
  });
  assert.equal(afterReopenUnpin.ok, true);
  assert.equal(harness.repo.getRecord(recordId).pinned, false);
  harness.provider.close();
  harness.repo.close();
  harness = openExitHarness(box.databasePath);
  box.harness = harness;
  assert.equal(harness.repo.getRecord(recordId).pinned, false);
  assert.equal(harness.repo.findAudits({ action: CONTROL_AUDIT.RECORD_UNPINNED }).length, 2);
  assert.equal(harness.repo.findTouches({}).length, 0);
});

test('X-01: a safety anchor returns an immediate owner notice with content; the notice list is owner-gated', (t) => {
  const box = openTemp(t);
  const harness = box.harness;

  const created = harness.handle.write({
    ...SCOPE, action: 'record_anchor', request: safetyRequest(),
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.pending, undefined);
  const recordId = created.recordId;
  const record = harness.repo.getRecord(recordId);
  assert.equal(record.entry, 'anchor');
  assert.equal(record.anchorKind, 'safety');
  assert.equal(record.state, 'provisional');
  assert.equal(record.ownerConfirmed, true);

  // Immediate notice content comes back with the write result.
  const notice = created.safetyNotice;
  assert.ok(notice, 'a safety anchor write must return safetyNotice immediately');
  assert.equal(notice.noticeId, recordId);
  assert.equal(notice.recordId, recordId);
  assert.equal(notice.status, 'pending');
  assert.equal(notice.gist, SAFETY_GIST);
  assert.equal(notice.anchorSourceRef, SAFETY_SOURCE);
  assert.equal(notice.reviewAt, REVIEW_AT);
  assert.equal(notice.ownerConfirmed, true);
  assert.equal(notice.canRevoke, true);
  assert.ok(notice.message.includes(SAFETY_GIST));
  assert.ok(notice.message.includes('撤销'));
  assert.equal(harness.repo.findAudits({ action: 'anchor_safety_notified' }).length, 1);

  // The durable aw_meta notice row must not duplicate the readable body.
  const rawMeta = harness.repo.getMeta(`anchor_safety_notice.v1:${recordId}`);
  assert.equal(rawMeta.includes(SAFETY_GIST), false);
  assert.equal(rawMeta.includes(SAFETY_SOURCE), false);

  // Owner sees it in the notice list with the same content.
  const listed = harness.handle.internal.control.listSafetyNotices(SCOPE);
  assert.equal(listed.ok, true);
  assert.equal(listed.total, 1);
  assert.equal(listed.notices[0].recordId, recordId);
  assert.equal(listed.notices[0].status, 'pending');
  assert.equal(listed.notices[0].gist, SAFETY_GIST);
  assert.equal(listed.notices[0].anchorSourceRef, SAFETY_SOURCE);
  assert.equal(listed.notices[0].message.includes(SAFETY_GIST), true);
  assert.equal(harness.handle.internal.anchor.listSafetyNotices(SCOPE).total, 1);

  // Neither a group-ledger session with an owner-context claim nor an unknown
  // session may read the owner-only notice list.
  assert.equal(harness.handle.internal.anchor.listSafetyNotices({
    sessionId: 'group-1', context: { channelId: OWNER },
  }).code, 'NOT_OWNER');
  assert.equal(harness.handle.internal.anchor.listSafetyNotices({
    sessionId: 'not-a-bound-session', context: { channelId: OWNER },
  }).code, 'NOT_OWNER');

  // Replaying record_anchor returns the same notice without a second audit.
  const replay = harness.handle.write({
    ...SCOPE, action: 'record_anchor', request: safetyRequest(),
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.recordId, recordId);
  assert.equal(replay.safetyNotice.status, 'pending');
  assert.equal(harness.repo.findAudits({ action: 'anchor_safety_notified' }).length, 1);
  assert.equal(harness.repo.findRecords({}).length, 1);
});

test('X-01: safety notice acknowledge/revoke is owner-gated, audited and idempotent; revoke forgets the anchor', async (t) => {
  const box = openTemp(t);
  const harness = box.harness;
  const created = harness.handle.write({
    ...SCOPE, action: 'record_anchor', request: safetyRequest(),
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  const recordId = created.recordId;

  // Forged owner claims cannot acknowledge or revoke.
  const forgedAck = harness.handle.internal.anchor.acknowledgeSafetyNotice({
    sessionId: 'group-1', context: { channelId: OWNER },
    opKey: 'x01-ack-forged', noticeId: recordId,
  });
  assert.equal(forgedAck.ok, false);
  assert.equal(forgedAck.code, 'NOT_OWNER');
  const forgedRevoke = harness.handle.internal.anchor.revokeSafetyNotice({
    sessionId: 'not-a-bound-session', context: { channelId: OWNER },
    opKey: 'x01-revoke-forged', noticeId: recordId,
  });
  assert.equal(forgedRevoke.ok, false);
  assert.equal(forgedRevoke.code, 'NOT_OWNER');
  assert.equal(harness.repo.getRecord(recordId).state, 'provisional');
  assert.equal(harness.repo.findAudits({ action: CONTROL_AUDIT.ANCHOR_SAFETY_REVOKED }).length, 0);

  const acked = harness.handle.internal.anchor.acknowledgeSafetyNotice({
    ...SCOPE, opKey: 'x01-ack-1', noticeId: recordId,
  });
  assert.equal(acked.ok, true, JSON.stringify(acked));
  assert.equal(acked.changed, true);
  assert.equal(acked.status, 'acknowledged');
  assert.equal(acked.notice.status, 'acknowledged');
  assert.equal(harness.repo.findAudits({ action: CONTROL_AUDIT.ANCHOR_SAFETY_ACKNOWLEDGED }).length, 1);

  const ackReplay = harness.handle.internal.anchor.acknowledgeSafetyNotice({
    ...SCOPE, opKey: 'x01-ack-1', noticeId: recordId,
  });
  assert.equal(ackReplay.ok, true);
  assert.equal(ackReplay.replayed, true);
  assert.equal(harness.repo.findAudits({ action: CONTROL_AUDIT.ANCHOR_SAFETY_ACKNOWLEDGED }).length, 1);
  const ackAgain = harness.handle.internal.anchor.acknowledgeSafetyNotice({
    ...SCOPE, opKey: 'x01-ack-2', noticeId: recordId,
  });
  assert.equal(ackAgain.ok, true);
  assert.equal(ackAgain.changed, false);
  assert.equal(harness.repo.findAudits({ action: CONTROL_AUDIT.ANCHOR_SAFETY_ACKNOWLEDGED }).length, 1);

  const revoked = harness.handle.internal.anchor.revokeSafetyNotice({
    ...SCOPE, opKey: 'x01-revoke-1', noticeId: recordId, reason: '主人不要了',
  });
  assert.equal(revoked.ok, true, JSON.stringify(revoked));
  assert.equal(revoked.changed, true);
  assert.equal(revoked.status, 'revoked');
  assert.equal(revoked.notice.status, 'revoked');
  assert.equal(revoked.notice.canRevoke, false);
  assert.equal(revoked.record.state, 'forgotten');
  assert.equal(harness.repo.getRecord(recordId).gist, '');
  assert.equal(harness.repo.getRecord(recordId).herWords, null);
  assert.ok(harness.repo.getTombstone(recordId));
  assert.equal(revoked.deletion_residual, 0);
  assert.equal(harness.repo.findAudits({ action: CONTROL_AUDIT.ANCHOR_SAFETY_REVOKED }).length, 1);
  assert.equal(await harness.handle.read({ ...SCOPE, id: recordId }), null);

  const revokeReplay = harness.handle.internal.anchor.revokeSafetyNotice({
    ...SCOPE, opKey: 'x01-revoke-1', noticeId: recordId, reason: '主人不要了',
  });
  assert.equal(revokeReplay.ok, true);
  assert.equal(revokeReplay.replayed, true);
  assert.equal(harness.repo.findAudits({ action: CONTROL_AUDIT.ANCHOR_SAFETY_REVOKED }).length, 1);
  const revokeAgain = harness.handle.internal.anchor.revokeSafetyNotice({
    ...SCOPE, opKey: 'x01-revoke-2', noticeId: recordId,
  });
  assert.equal(revokeAgain.ok, true);
  assert.equal(revokeAgain.changed, false);
  assert.equal(harness.repo.findAudits({ action: CONTROL_AUDIT.ANCHOR_SAFETY_REVOKED }).length, 1);

  // The notice list now reports the revoked state (canonical gist is erased).
  const listed = harness.handle.internal.control.listSafetyNotices(SCOPE);
  assert.equal(listed.ok, true);
  assert.equal(listed.total, 1);
  assert.equal(listed.notices[0].status, 'revoked');
  assert.equal(listed.notices[0].canRevoke, false);
  assert.equal(listed.notices[0].gist, '');

  // A revoked notice cannot be acknowledged again.
  const ackAfterRevoke = harness.handle.internal.anchor.acknowledgeSafetyNotice({
    ...SCOPE, opKey: 'x01-ack-after-revoke', noticeId: recordId,
  });
  assert.equal(ackAfterRevoke.ok, false);
  assert.equal(ackAfterRevoke.code, 'INVALID');

  // Status survives a reopen (revoked stays revoked; record stays forgotten).
  harness.provider.close();
  harness.repo.close();
  const reopened = openExitHarness(box.databasePath);
  box.harness = reopened;
  assert.equal(reopened.repo.getRecord(recordId).state, 'forgotten');
  const afterReopen = reopened.handle.internal.control.listSafetyNotices(SCOPE);
  assert.equal(afterReopen.notices[0].status, 'revoked');
});
