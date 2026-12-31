/**
 * M2-01 — consolidate provider / handle wiring (local closed loop).
 *
 * Real in-memory Repository + real createAssociativeMemoryProvider / createHandle.
 * Covers: handle.consolidate is Session-Gate gated; dryRun/apply/rollback via
 * the handle; opKey replay and STALE; error rollback; authorization generation
 * (shared reader) rotation; FTS/index catch-up after apply and rollback; and
 * the read/recall view matches the canonical state. The consolidated records
 * keep their confidence / touch fields / AssociationEdge untouched and a
 * forgotten/tombstoned record is never revived.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { POLICY_VERSION } from '../src/core/constants.mjs';
import { newCuriosityRecord } from '../src/core/lifecycle.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { GLOBAL_PAUSE_META_KEY } from '../src/services/control-flags.mjs';
import { CONSOLIDATE_AUDIT } from '../src/services/consolidate-service.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';

const T0 = '2027-06-01T12:00:00.000Z'; // midday UTC: lazy only, no sweep window
const PAST = '2027-05-01T00:00:00.000Z';
const FUTURE = '2027-08-01T00:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSION = 'desk-consolidate-1';
const SESSION2 = 'desk-consolidate-2';

let seq = 0;
const op = (label = 'op') => `cc-${label}-${++seq}`;
const nextId = (prefix = 'rec') => `${prefix}_cc_${++seq}`;

function scope(extra = {}) {
  return { sessionId: SESSION, context: { channelId: OWNER_DESK }, ...extra };
}

function makeDescriptor(flags) {
  const ledger = [
    { id: SESSION, channelId: OWNER_DESK, context: { channelId: OWNER_DESK } },
    { id: SESSION2, channelId: OWNER_DESK, context: { channelId: OWNER_DESK } },
  ];
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:consolidate-provider-wiring',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'consolidate-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => flags.enabled,
    isPaused: () => flags.paused,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => id === SESSION || id === SESSION2,
    sessions: () => ledger.map((row) => ({ ...row })),
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r-consolidate' }),
    transferStatus: () => null,
    sessionContext: () => ({ channelId: OWNER_DESK }),
    beforeMemoryStep: () => ({ channelId: OWNER_DESK }),
    contextForStep: (payload) => ({
      channelId: OWNER_DESK,
      projection: payload?.projection ?? null,
    }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
}

function makeWorld(t, options = {}) {
  const clock = { now: options.start ?? T0 };
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => clock.now });
  t.after(() => repo.close());
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => clock.now,
    ...(options.sharedReader === undefined ? {} : { sharedReader: options.sharedReader }),
  });
  t.after(() => provider.close());
  const flags = { enabled: true, paused: false };
  const handle = provider.registerConsumer(makeDescriptor(flags));
  const bound = handle.bindSession(SESSION, { channelId: OWNER_DESK });
  assert.equal(bound.ok, true, JSON.stringify(bound));
  return { db, repo, clock, flags, provider, handle };
}

function addRecord(repo, overrides = {}) {
  const id = overrides.id ?? nextId('rec');
  const record = newCuriosityRecord({
    id,
    now: T0,
    gist: `渡鸦 记住 人脸 ${id}`,
    herWords: `渡鸦原话 ${id}`,
    ...overrides,
  });
  delete record.evidenceIds;
  repo.insertRecord(record);
  return id;
}

function addEvidence(repo, recordId) {
  const n = ++seq;
  const interestId = `int_cc_${n}`;
  const questionId = `q_cc_${n}`;
  const inquiryId = `inq_cc_${n}`;
  const evidenceId = `ev_cc_${n}`;
  repo.insertInterest({
    id: interestId,
    herWords: `问题词 ${n}`,
    whyInteresting: '想弄明白',
    state: 'open',
    seenAt: T0,
    createdAt: T0,
    updatedAt: T0,
  });
  repo.insertQuestion({
    id: questionId,
    interestId,
    text: `渡鸦能记多久 ${n}？`,
    herWords: `渡鸦原话问题 ${n}`,
    gap: { known: [], missing: '能记多久', guesses: [] },
    whyNow: '此刻想问',
    origin: 'conversation',
    createdAt: T0,
    updatedAt: T0,
  });
  repo.insertInquiry({
    id: inquiryId,
    questionId,
    trigger: 'manual',
    state: 'done',
    policyVersion: POLICY_VERSION,
    startedAt: T0,
    createdAt: T0,
    updatedAt: T0,
  });
  repo.insertEvidence({
    id: evidenceId,
    questionId,
    inquiryId,
    kind: 'said',
    quote: `逐字证据 ${evidenceId}`,
    accessedAt: T0,
    verification: 'attested_by_her',
    credibility: 0.5,
    state: 'active',
    createdAt: T0,
    updatedAt: T0,
  });
  repo.linkRecordEvidence(recordId, evidenceId);
  return evidenceId;
}

function addEdge(repo, id, fromRecordId, toRecordId) {
  return repo.insertAssociationEdge({
    id,
    fromRecordId,
    toRecordId,
    relation: 'thematic',
    why: '既有联想边，不得被 consolidate 加强',
    strength: 0.5,
    coActivationCount: 1,
    lastActivatedAt: T0,
    createdAt: T0,
    updatedAt: T0,
  });
}

function dump(repo) {
  const db = repo.getRawConnection();
  const names = [
    'am_record',
    'am_record_evidence',
    'am_contradiction',
    'am_touch',
    'am_association_edge',
    'am_audit',
    'am_meta',
    'am_idempotency',
    'am_evidence',
  ];
  const out = {};
  for (const name of names) {
    out[name] = db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all();
  }
  return JSON.parse(JSON.stringify(out));
}

function countRows(repo, table) {
  return repo.getRawConnection().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
}

function ftsIds(repo) {
  try {
    return repo.getRawConnection()
      .prepare('SELECT record_id AS id FROM record_index_fts ORDER BY record_id')
      .all()
      .map((row) => row.id);
  } catch {
    return null;
  }
}

function syncIndex(handle) {
  const out = handle.internal.maintenance.runIndex(scope());
  assert.equal(out.ok, true, JSON.stringify(out));
  return out;
}

function hitIds(recall) {
  return (recall.hits ?? []).map((hit) => hit.recordId ?? hit.id ?? hit.record?.id ?? null)
    .filter((id) => typeof id === 'string');
}

// ---------------------------------------------------------------------------
// gating
// ---------------------------------------------------------------------------

test('M2-01 wiring: handle.consolidate and internal.consolidate are Session-Gate gated, including pause/global pause/dispose', async (t) => {
  const w = makeWorld(t);
  const keep = addRecord(w.repo);
  const member = addRecord(w.repo);
  const actions = [{ type: 'merge', keepId: keep, memberIds: [member] }];
  const before = dump(w.repo);

  const noOwner = w.handle.consolidate({ actions, opKey: op('no-owner'), baseRevision: '0' });
  assert.equal(noOwner.ok, false);
  assert.equal(noOwner.code, 'NOT_OWNER');
  const noOwnerDry = w.handle.consolidate({ actions, dryRun: true });
  assert.equal(noOwnerDry.code, 'NOT_OWNER');
  const internalNoOwner = w.handle.internal.consolidate.apply({ actions, opKey: op('i-no-owner'), baseRevision: '0' });
  assert.equal(internalNoOwner.code, 'NOT_OWNER');
  const readNoOwner = w.handle.internal.consolidate.listChangeSets({});
  assert.equal(readNoOwner.code, 'NOT_OWNER');

  const unbound = w.handle.consolidate({
    ...scope(), sessionId: 'nobody', actions, opKey: op('unbound'), baseRevision: '0',
  });
  assert.equal(unbound.code, 'NOT_OWNER');
  const wrongChannel = w.handle.consolidate({
    ...scope(), context: { channelId: 'group:g1' }, actions, opKey: op('wrong-channel'), baseRevision: '0',
  });
  assert.equal(wrongChannel.code, 'NOT_OWNER');
  assert.deepEqual(dump(w.repo), before);

  w.flags.enabled = false;
  assert.equal(w.handle.consolidate({ ...scope(), dryRun: true, actions }).code, 'NOT_OWNER');
  w.flags.enabled = true;
  w.flags.paused = true;
  assert.equal(w.handle.consolidate({ ...scope(), dryRun: true, actions }).code, 'NOT_OWNER');
  w.flags.paused = false;

  w.repo.setMeta(GLOBAL_PAUSE_META_KEY, '1');
  const globalPaused = w.handle.consolidate({ ...scope(), dryRun: true, actions });
  assert.equal(globalPaused.ok, false);
  assert.equal(globalPaused.code, 'NOT_OWNER');
  assert.equal(globalPaused.reason, 'global-paused');
  const globalPausedInternal = w.handle.internal.consolidate.dryRun({ ...scope(), actions });
  assert.equal(globalPausedInternal.reason, 'global-paused');
  w.repo.setMeta(GLOBAL_PAUSE_META_KEY, '0');

  w.handle.releaseSession(SESSION);
  const released = w.handle.consolidate({ ...scope(), actions, opKey: op('released'), baseRevision: '0' });
  assert.equal(released.code, 'NOT_OWNER');
  w.handle.bindSession(SESSION, { channelId: OWNER_DESK });
  assert.equal(w.repo.getRecord(member).state, 'provisional');

  w.handle.dispose();
  const disposed = w.handle.consolidate({ ...scope(), dryRun: true, actions });
  assert.equal(disposed.code, 'NOT_OWNER');
  const disposedRead = w.handle.internal.consolidate.getRevision(scope());
  assert.equal(disposedRead.code, 'NOT_OWNER');
});

// ---------------------------------------------------------------------------
// dry-run -> apply -> index/recall/read
// ---------------------------------------------------------------------------

test('M2-01 wiring: handle dryRun writes nothing; apply merges, runs index catch-up and read/recall/FTS all agree', async (t) => {
  const w = makeWorld(t);
  const keep = addRecord(w.repo, {
    gist: '渡鸦 记住 人脸 keep',
    herWords: 'keep her words',
    confidence: 0.5,
  });
  const member = addRecord(w.repo, {
    gist: '渡鸦 记住 人脸 member',
    herWords: 'member her words',
    confidence: 0.5,
  });
  const eKeep = addEvidence(w.repo, keep);
  const eMember = addEvidence(w.repo, member);
  const edge = addEdge(w.repo, nextId('edge'), keep, member);
  const edgeBefore = w.repo.getAssociationEdge(edge.id);

  syncIndex(w.handle);
  assert.deepEqual(ftsIds(w.repo), [keep, member].sort());

  // First owner:desk recall is the lazy-maintenance round; take the snapshot
  // after it so the dry-run comparison only observes consolidate's own writes.
  const initialRecall = await w.handle.recall({ ...scope(), query: '渡鸦', topK: 8 });
  assert.equal(initialRecall.ok, true);
  assert.deepEqual(new Set(hitIds(initialRecall)), new Set([keep, member]));
  const before = dump(w.repo);

  const actions = [{ type: 'merge', keepId: keep, memberIds: [member] }];
  const dry = w.handle.consolidate({ ...scope(), dryRun: true, actions, now: T0 });
  assert.equal(dry.ok, true, JSON.stringify(dry));
  assert.equal(dry.dryRun, true);
  assert.equal(dry.revision, '0');
  assert.deepEqual(dry.merged, [member]);
  assert.equal(dry.counts.evidenceLinksAdded, 1);
  assert.deepEqual(dump(w.repo), before, 'handle dryRun must not write a single row');

  const applied = w.handle.consolidate({
    ...scope(),
    opKey: op('apply'),
    baseRevision: dry.revision,
    actions,
    now: T0,
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.revision, '1');
  assert.equal(applied.replayed, false);
  assert.equal(applied.changeSet.status, 'applied');
  assert.equal(Object.hasOwn(applied.changeSet, 'generation'), false, 'generation token is not exposed');
  assert.equal(applied.index.ok, true);
  assert.equal(Array.isArray(applied.index.removed), true);
  assert.ok(applied.index.removed.includes(member), 'catch-up removes the superseded FTS row');

  // Canonical state.
  assert.equal(w.repo.getRecord(member).state, 'superseded');
  assert.equal(w.repo.getRecord(member).supersededBy, keep);
  assert.equal(w.repo.getRecord(member).herWords, 'member her words');
  assert.equal(w.repo.getRecord(keep).herWords, 'keep her words');
  assert.equal(w.repo.getRecord(keep).gist, '渡鸦 记住 人脸 keep');
  assert.equal(w.repo.getRecord(keep).confidence, 0.5);
  assert.equal(w.repo.getRecord(member).confidence, 0.5);
  assert.deepEqual(
    w.repo.listRecordEvidence(keep).sort(),
    [eKeep, eMember].sort(),
    'survivor gains the union; originals stay on the absorbed row',
  );
  assert.deepEqual(w.repo.listRecordEvidence(member), [eMember]);
  assert.deepEqual(w.repo.getAssociationEdge(edge.id), edgeBefore);
  assert.equal(w.repo.findAssociationEdges({}).length, 1);
  assert.equal(countRows(w.repo, 'am_touch'), 0);
  assert.equal(w.repo.getRecord(keep).touchCount, 0);
  assert.equal(w.repo.getRecord(keep).lastTouchedAt, T0);

  // FTS raw table now only has the survivor; the gated index search agrees.
  assert.deepEqual(ftsIds(w.repo), [keep]);
  const indexSearch = w.handle.internal.index.search({ ...scope(), cue: '渡鸦', topK: 8 });
  assert.equal(indexSearch.ok, true);
  assert.deepEqual(hitIds(indexSearch), [keep]);

  // Recall and read go through the same canonical hard filters.
  const recalled = await w.handle.recall({ ...scope(), query: '渡鸦', topK: 8 });
  assert.equal(recalled.ok, true, JSON.stringify(recalled));
  assert.deepEqual(hitIds(recalled), [keep]);
  assert.equal(w.handle.read({ ...scope(), id: member }), null);
  const keptRead = w.handle.read({ ...scope(), id: keep });
  assert.ok(keptRead && keptRead.ref && keptRead.ref.id === keep);

  assert.equal(w.repo.findAudits({ action: CONSOLIDATE_AUDIT.CHANGE_SET_APPLIED }).length, 1);
  assert.equal(w.repo.findAudits({ action: CONSOLIDATE_AUDIT.RECORD_MERGED }).length, 1);
});

// ---------------------------------------------------------------------------
// rollback through the handle
// ---------------------------------------------------------------------------

test('M2-01 wiring: handle rollback restores canonical + FTS/read/recall and verifyChangeSet confirms it', async (t) => {
  const w = makeWorld(t);
  const keep = addRecord(w.repo, { gist: '渡鸦 记住 人脸 keep', herWords: 'keep her words' });
  const member = addRecord(w.repo, { gist: '渡鸦 记住 人脸 member', herWords: 'member her words' });
  const due = addRecord(w.repo, { gist: '渡鸦 到期 due', expiresAt: PAST, herWords: 'due her words' });
  const eKeep = addEvidence(w.repo, keep);
  const eMember = addEvidence(w.repo, member);
  syncIndex(w.handle);
  assert.deepEqual(ftsIds(w.repo), [due, keep, member].sort());

  const actions = [
    { type: 'merge', keepId: keep, memberIds: [member] },
    { type: 'expire', recordId: due },
  ];
  const dry = w.handle.consolidate({ ...scope(), dryRun: true, actions, now: T0 });
  assert.equal(dry.ok, true, JSON.stringify(dry));
  const applied = w.handle.consolidate({
    ...scope(), opKey: op('rollback-apply'), baseRevision: dry.revision, actions, now: T0,
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(w.repo.getRecord(due).state, 'expired');
  assert.equal(w.repo.getRecord(member).state, 'superseded');
  assert.deepEqual(ftsIds(w.repo), [keep]);

  // Read/recall see only the survivor after the consolidated state.
  const afterApplyRecall = await w.handle.recall({ ...scope(), query: '渡鸦', topK: 8 });
  assert.deepEqual(hitIds(afterApplyRecall), [keep]);
  assert.equal(w.handle.read({ ...scope(), id: due }), null);
  assert.equal(w.handle.read({ ...scope(), id: member }), null);

  const rolled = w.handle.consolidate({
    ...scope(), mode: 'rollback', changeSetId: applied.changeSetId, revision: '1',
    opKey: op('rollback'), now: T0,
  });
  assert.equal(rolled.ok, true, JSON.stringify(rolled));
  assert.equal(rolled.revision, '2');
  assert.equal(rolled.replayed, false);
  assert.equal(rolled.changeSet.status, 'rolled_back');
  assert.equal(rolled.restored.records, 2);
  assert.equal(rolled.restored.evidenceLinks, 1);
  assert.equal(rolled.restored.contradictions, 0);
  assert.equal(rolled.index.ok, true);
  assert.equal(Object.hasOwn(rolled.changeSet, 'generation'), false);

  assert.equal(w.repo.getRecord(member).state, 'provisional');
  assert.equal(w.repo.getRecord(due).state, 'provisional');
  assert.deepEqual(w.repo.listRecordEvidence(keep), [eKeep]);
  assert.deepEqual(w.repo.listRecordEvidence(member), [eMember]);
  assert.deepEqual(ftsIds(w.repo), [due, keep, member].sort(), 'rollback catch-up re-indexes restored rows');

  const afterRollbackRecall = await w.handle.recall({ ...scope(), query: '渡鸦', topK: 8 });
  // The due record's state is restored to provisional, but its expiresAt is
  // still in the past: recall's own validity filter keeps it hidden (rollback
  // restores the pre-apply snapshot, not a renewal).
  assert.deepEqual(new Set(hitIds(afterRollbackRecall)), new Set([keep, member]));
  assert.ok(w.handle.read({ ...scope(), id: member }));
  assert.equal(w.handle.read({ ...scope(), id: due }), null);
  assert.equal(w.repo.getRecord(due).expiresAt, PAST);

  const verified = w.handle.internal.consolidate.verifyChangeSet({
    ...scope(), changeSetId: applied.changeSetId,
  });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(verified.status, 'rolled_back');
  assert.equal(verified.verified, true);

  const view = w.handle.internal.consolidate.getChangeSet({
    ...scope(), changeSetId: applied.changeSetId,
  });
  assert.equal(view.id, applied.changeSetId);
  assert.equal(view.status, 'rolled_back');
  assert.equal(Object.hasOwn(view, 'generation'), false);
  const list = w.handle.internal.consolidate.listChangeSets(scope());
  assert.equal(Array.isArray(list), true);
  assert.equal(list.some((entry) => entry.id === applied.changeSetId), true);
  assert.equal(Object.hasOwn(list[0], 'generation'), false);
  assert.equal(w.handle.internal.consolidate.getRevision(scope()), '2');
});

// ---------------------------------------------------------------------------
// atomic failure / opKey idempotency / STALE / LIFO
// ---------------------------------------------------------------------------

test('M2-01 wiring: a failing batch is rolled back whole and the same opKey stays retryable', (t) => {
  const w = makeWorld(t);
  const keep = addRecord(w.repo);
  const member = addRecord(w.repo);
  addEvidence(w.repo, member);
  const notDue = addRecord(w.repo, { expiresAt: FUTURE });
  syncIndex(w.handle);
  const before = dump(w.repo);

  const badKey = op('bad-batch');
  const failed = w.handle.consolidate({
    ...scope(),
    opKey: badKey,
    baseRevision: '0',
    actions: [
      { type: 'merge', keepId: keep, memberIds: [member] },
      { type: 'expire', recordId: notDue },
    ],
    now: T0,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'INVALID');
  assert.deepEqual(dump(w.repo), before, 'the merge from the failed batch must not survive');
  assert.equal(w.handle.internal.consolidate.getRevision(scope()), '0');
  assert.equal(w.repo.getIdempotency(badKey), null);

  const retry = w.handle.consolidate({
    ...scope(),
    opKey: badKey,
    baseRevision: '0',
    actions: [{ type: 'merge', keepId: keep, memberIds: [member] }],
    now: T0,
  });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(w.repo.getRecord(member).state, 'superseded');
  assert.equal(w.handle.internal.consolidate.getRevision(scope()), '1');
});

// ---------------------------------------------------------------------------
// regressions: BH-M2-03 apply replay after rollback + session-scoped reads
// ---------------------------------------------------------------------------

test('M2-01 regression (BH-M2-03): replaying an apply opKey after rollback is STALE, not ok/replayed', (t) => {
  const w = makeWorld(t);
  const keep = addRecord(w.repo);
  const member = addRecord(w.repo);
  syncIndex(w.handle);
  const actions = [{ type: 'merge', keepId: keep, memberIds: [member] }];
  const dry = w.handle.consolidate({ ...scope(), dryRun: true, actions, now: T0 });
  const args = {
    ...scope(), opKey: op('bh-replay-apply'), baseRevision: dry.revision, actions, now: T0,
  };
  const applied = w.handle.consolidate(args);
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const rolled = w.handle.consolidate({
    ...scope(), mode: 'rollback', changeSetId: applied.changeSetId, revision: '1',
    opKey: op('bh-replay-roll'), now: T0,
  });
  assert.equal(rolled.ok, true, JSON.stringify(rolled));
  assert.equal(w.repo.getRecord(member).state, 'provisional');
  const before = dump(w.repo);

  const replay = w.handle.consolidate(args);
  assert.equal(replay.replayed, true);
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'STALE');
  assert.equal(replay.changeSet.status, 'rolled_back');
  assert.equal(w.repo.getRecord(member).state, 'provisional');
  assert.deepEqual(dump(w.repo), before, 'a rejected replay must not write anything');
  assert.equal(w.handle.internal.consolidate.getRevision(scope()), '2');

  // The rolled-back work can still be applied as a fresh attempt (new opKey,
  // a dryRun on the current revision).
  const dry2 = w.handle.consolidate({ ...scope(), dryRun: true, actions, now: T0 });
  assert.equal(dry2.ok, true, JSON.stringify(dry2));
  assert.equal(dry2.revision, '2');
  const fresh = w.handle.consolidate({
    ...scope(), opKey: op('bh-replay-fresh'), baseRevision: '2', actions, now: T0,
  });
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  assert.equal(fresh.replayed, false);
  assert.equal(w.repo.getRecord(member).state, 'superseded');
});

test('M2-01 regression: change-set read views are scoped to the calling session/owner', (t) => {
  const w = makeWorld(t);
  const keep = addRecord(w.repo);
  const member = addRecord(w.repo);
  const actions = [{ type: 'merge', keepId: keep, memberIds: [member] }];
  const dry = w.handle.consolidate({ ...scope(), dryRun: true, actions, now: T0 });
  const applied = w.handle.consolidate({
    ...scope(), opKey: op('session-view'), baseRevision: dry.revision, actions, now: T0,
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));

  // The owning session still sees its own change set.
  const mine = w.handle.internal.consolidate.getChangeSet({
    ...scope(), changeSetId: applied.changeSetId,
  });
  assert.equal(mine.id, applied.changeSetId);
  assert.equal(w.handle.internal.consolidate.listChangeSets(scope()).length, 1);
  assert.equal(
    w.handle.internal.consolidate.verifyChangeSet({ ...scope(), changeSetId: applied.changeSetId }).ok,
    true,
  );

  // Another bound owner:desk session on the same provider/handle must not read
  // this session's change-set views.
  const bound2 = w.handle.bindSession(SESSION2, { channelId: OWNER_DESK });
  assert.equal(bound2.ok, true, JSON.stringify(bound2));
  const other = { sessionId: SESSION2, context: { channelId: OWNER_DESK } };
  assert.equal(
    w.handle.internal.consolidate.getChangeSet({ ...other, changeSetId: applied.changeSetId }),
    null,
  );
  assert.equal(
    w.handle.internal.consolidate.getChangeSet({ ...other, id: applied.changeSetId }),
    null,
  );
  assert.deepEqual(w.handle.internal.consolidate.listChangeSets(other), []);
  const seen = w.handle.internal.consolidate.verifyChangeSet({
    ...other, changeSetId: applied.changeSetId,
  });
  assert.equal(seen.ok, false);
  assert.equal(seen.code, 'NOT_OWNER');

  // Session 2's own change set stays private to it as well.
  const due = addRecord(w.repo, { expiresAt: PAST });
  const dry2 = w.handle.consolidate({
    ...other, dryRun: true, actions: [{ type: 'expire', recordId: due }], now: T0,
  });
  assert.equal(dry2.ok, true, JSON.stringify(dry2));
  const applied2 = w.handle.consolidate({
    ...other, opKey: op('session-view-2'), baseRevision: dry2.revision,
    actions: [{ type: 'expire', recordId: due }], now: T0,
  });
  assert.equal(applied2.ok, true, JSON.stringify(applied2));
  assert.deepEqual(w.handle.internal.consolidate.listChangeSets(scope()).map((c) => c.id), [applied.changeSetId]);
  assert.deepEqual(w.handle.internal.consolidate.listChangeSets(other).map((c) => c.id), [applied2.changeSetId]);
  assert.equal(
    w.handle.internal.consolidate.getChangeSet({ ...scope(), changeSetId: applied2.changeSetId }),
    null,
  );
  assert.equal(
    w.handle.internal.consolidate.verifyChangeSet({ ...scope(), changeSetId: applied2.changeSetId }).code,
    'NOT_OWNER',
  );
});

test('M2-01 wiring: same opKey replays without effect, changed payload or old baseRevision is STALE', (t) => {
  const w = makeWorld(t);
  const keep = addRecord(w.repo);
  const member = addRecord(w.repo);
  const due = addRecord(w.repo, { expiresAt: PAST });
  syncIndex(w.handle);

  const actions = [{ type: 'merge', keepId: keep, memberIds: [member] }];
  const dry = w.handle.consolidate({ ...scope(), dryRun: true, actions, now: T0 });
  assert.equal(dry.ok, true, JSON.stringify(dry));
  const args = { ...scope(), opKey: op('idem'), baseRevision: dry.revision, actions, now: T0 };
  const first = w.handle.consolidate(args);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.revision, '1');
  const afterFirst = dump(w.repo);

  const replay = w.handle.consolidate(args);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.changeSetId, first.changeSetId);
  assert.equal(replay.revision, '1');
  assert.deepEqual(dump(w.repo), afterFirst, 'replay must not repeat effects or index writes');

  const conflict = w.handle.consolidate({
    ...scope(),
    opKey: args.opKey,
    baseRevision: dry.revision,
    actions: [{ type: 'expire', recordId: due }],
    now: T0,
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'STALE');
  assert.deepEqual(dump(w.repo), afterFirst);

  const staleBase = w.handle.consolidate({
    ...scope(),
    opKey: op('stale-base'),
    baseRevision: dry.revision,
    actions,
    now: T0,
  });
  assert.equal(staleBase.ok, false);
  assert.equal(staleBase.code, 'STALE');
  assert.deepEqual(dump(w.repo), afterFirst);

  // A new dryRun sees revision 1 and the remaining work can proceed.
  const dry2 = w.handle.consolidate({
    ...scope(), dryRun: true, actions: [{ type: 'expire', recordId: due }], now: T0,
  });
  assert.equal(dry2.revision, '1');
  const second = w.handle.consolidate({
    ...scope(), opKey: op('second'), baseRevision: dry2.revision,
    actions: [{ type: 'expire', recordId: due }], now: T0,
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.revision, '2');
  assert.equal(w.repo.getRecord(due).state, 'expired');
});

test('M2-01 wiring: rollback is LIFO through the handle and checks the current revision', (t) => {
  const w = makeWorld(t);
  const keep = addRecord(w.repo);
  const member = addRecord(w.repo);
  const due = addRecord(w.repo, { expiresAt: PAST });
  syncIndex(w.handle);

  const dryA = w.handle.consolidate({
    ...scope(), dryRun: true, actions: [{ type: 'merge', keepId: keep, memberIds: [member] }], now: T0,
  });
  const a = w.handle.consolidate({
    ...scope(), opKey: op('lifo-A'), baseRevision: dryA.revision,
    actions: [{ type: 'merge', keepId: keep, memberIds: [member] }], now: T0,
  });
  assert.equal(a.ok, true, JSON.stringify(a));
  const dryB = w.handle.consolidate({
    ...scope(), dryRun: true, actions: [{ type: 'expire', recordId: due }], now: T0,
  });
  const b = w.handle.consolidate({
    ...scope(), opKey: op('lifo-B'), baseRevision: dryB.revision,
    actions: [{ type: 'expire', recordId: due }], now: T0,
  });
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.revision, '2');
  const snapshot = dump(w.repo);

  const notTop = w.handle.consolidate({
    ...scope(), mode: 'rollback', changeSetId: a.changeSetId, revision: '2', opKey: op('lifo-not-top'),
  });
  assert.equal(notTop.ok, false);
  assert.equal(notTop.code, 'STALE');
  const wrongRevision = w.handle.consolidate({
    ...scope(), mode: 'rollback', changeSetId: b.changeSetId, revision: '1', opKey: op('lifo-wrong-rev'),
  });
  assert.equal(wrongRevision.code, 'STALE');
  assert.deepEqual(dump(w.repo), snapshot);

  const rolledB = w.handle.consolidate({
    ...scope(), mode: 'rollback', changeSetId: b.changeSetId, revision: '2', opKey: op('lifo-roll-B'),
  });
  assert.equal(rolledB.ok, true, JSON.stringify(rolledB));
  assert.equal(rolledB.revision, '3');
  const rolledA = w.handle.consolidate({
    ...scope(), mode: 'rollback', changeSetId: a.changeSetId, revision: '3', opKey: op('lifo-roll-A'),
  });
  assert.equal(rolledA.ok, true, JSON.stringify(rolledA));
  assert.equal(rolledA.revision, '4');
  assert.equal(w.repo.getRecord(member).state, 'provisional');
  assert.equal(w.repo.getRecord(due).state, 'provisional');
  assert.deepEqual(ftsIds(w.repo), [due, keep, member].sort());
});

// ---------------------------------------------------------------------------
// authorization generation / shared reader
// ---------------------------------------------------------------------------

test('M2-01 wiring: shared generation rotation blocks apply and old-generation rollback; rebind gives a fresh grant', (t) => {
  let shared = { shared: false, generation: 'g1' };
  const w = makeWorld(t, { sharedReader: () => shared });
  const keep = addRecord(w.repo);
  const member = addRecord(w.repo);
  const due = addRecord(w.repo, { expiresAt: PAST });
  const actions = [{ type: 'merge', keepId: keep, memberIds: [member] }];

  const dry = w.handle.consolidate({ ...scope(), dryRun: true, actions, now: T0 });
  assert.equal(dry.ok, true, JSON.stringify(dry));
  const applied = w.handle.consolidate({
    ...scope(), opKey: op('gen1-apply'), baseRevision: dry.revision, actions, now: T0,
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.revision, '1');

  shared = { shared: false, generation: 'g2' };
  const before = dump(w.repo);
  const denied = w.handle.consolidate({
    ...scope(), dryRun: true, actions: [{ type: 'expire', recordId: due }], now: T0,
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'NOT_OWNER');
  assert.deepEqual(dump(w.repo), before);

  const rebound = w.handle.bindSession(SESSION, { channelId: OWNER_DESK });
  assert.equal(rebound.ok, true, JSON.stringify(rebound));

  // The old change set carries generation g1: the new grant (g2) must not be
  // able to use it to undo. Same opKey replay also becomes STALE (payload
  // includes the gate-derived generation).
  const oldRollback = w.handle.consolidate({
    ...scope(), mode: 'rollback', changeSetId: applied.changeSetId, revision: '1', opKey: op('gen2-old-roll'),
  });
  assert.equal(oldRollback.ok, false);
  assert.equal(oldRollback.code, 'NOT_OWNER');
  assert.equal(w.repo.getRecord(member).state, 'superseded');
  const oldReplay = w.handle.consolidate({
    ...scope(), opKey: 'cc-gen1-apply', baseRevision: dry.revision, actions, now: T0,
  });
  assert.equal(oldReplay.ok, false);
  assert.equal(oldReplay.code, 'STALE');

  // A fresh grant at g2 can do new work.
  const dry2 = w.handle.consolidate({
    ...scope(), dryRun: true, actions: [{ type: 'expire', recordId: due }], now: T0,
  });
  assert.equal(dry2.ok, true, JSON.stringify(dry2));
  const fresh = w.handle.consolidate({
    ...scope(), opKey: op('gen2-apply'), baseRevision: dry2.revision,
    actions: [{ type: 'expire', recordId: due }], now: T0,
  });
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  assert.equal(fresh.revision, '2');
  const freshRollback = w.handle.consolidate({
    ...scope(), mode: 'rollback', changeSetId: fresh.changeSetId, revision: '2', opKey: op('gen2-roll'),
  });
  assert.equal(freshRollback.ok, true, JSON.stringify(freshRollback));
  assert.equal(freshRollback.revision, '3');
  assert.equal(w.repo.getRecord(due).state, 'provisional');
});

// ---------------------------------------------------------------------------
// design fields (`scope`, `recordIds`) and internal namespace
// ---------------------------------------------------------------------------

test('M2-01 wiring: design fields scope/recordIds are enforced; internal read views are gated', (t) => {
  const w = makeWorld(t);
  const keep = addRecord(w.repo);
  const member = addRecord(w.repo);
  syncIndex(w.handle);
  const actions = [{ type: 'merge', keepId: keep, memberIds: [member] }];

  const wrongScope = w.handle.consolidate({ ...scope(), dryRun: true, scope: 'group:g1', actions });
  assert.equal(wrongScope.ok, false);
  assert.equal(wrongScope.code, 'INVALID');

  const narrow = w.handle.consolidate({ ...scope(), dryRun: true, recordIds: [keep], actions });
  assert.equal(narrow.ok, false);
  assert.equal(narrow.code, 'INVALID');
  assert.equal(w.repo.getRecord(member).state, 'provisional');

  const allowed = w.handle.consolidate({ ...scope(), dryRun: true, recordIds: [keep, member], actions });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.deepEqual(allowed.recordIds, [keep, member]);
  const applied = w.handle.consolidate({
    ...scope(), opKey: op('record-ids'), baseRevision: allowed.revision, actions,
    recordIds: [keep, member], scope: OWNER_DESK, now: T0,
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));

  const missingActions = w.handle.consolidate({ ...scope(), dryRun: true });
  assert.equal(missingActions.ok, false);
  assert.equal(missingActions.code, 'INVALID');
  const badMode = w.handle.consolidate({ ...scope(), mode: 'nope', actions });
  assert.equal(badMode.ok, false);
  assert.equal(badMode.code, 'INVALID');
  const noOpKey = w.handle.consolidate({ ...scope(), actions, baseRevision: '0' });
  assert.equal(noOpKey.ok, false);
  assert.equal(noOpKey.code, 'INVALID');

  // Internal read views: gated when called without a bound owner.
  const readDenied = w.handle.internal.consolidate.getChangeSet({ changeSetId: applied.changeSetId });
  assert.equal(readDenied.ok, false);
  assert.equal(readDenied.code, 'NOT_OWNER');
  const verifyDenied = w.handle.internal.consolidate.verifyChangeSet({ changeSetId: applied.changeSetId });
  assert.equal(verifyDenied.code, 'NOT_OWNER');
  const revisionDenied = w.handle.internal.consolidate.getRevision({});
  assert.equal(revisionDenied.code, 'NOT_OWNER');

  const view = w.handle.internal.consolidate.getChangeSet({ ...scope(), id: applied.changeSetId });
  assert.equal(view.id, applied.changeSetId);
  assert.equal(Object.hasOwn(view, 'generation'), false);
  const verified = w.handle.internal.consolidate.verifyChangeSet({ ...scope(), changeSetId: applied.changeSetId });
  assert.equal(verified.ok, true);
  assert.equal(verified.verified, true);
  assert.equal(w.handle.internal.consolidate.getRevision(scope()), '1');
});

// ---------------------------------------------------------------------------
// contradiction resolution through the wired handle
// ---------------------------------------------------------------------------

test('M2-01 wiring: resolveContradiction lands a Contradiction.resolution via handle and rollback restores disputed state', async (t) => {
  const w = makeWorld(t);
  const a = addRecord(w.repo, { gist: '渡鸦 记人脸 A', herWords: 'A her words' });
  const b = addRecord(w.repo, { gist: '渡鸦 记人脸 B', herWords: 'B her words' });
  const evA = addEvidence(w.repo, a);
  const evB = addEvidence(w.repo, b);
  syncIndex(w.handle);

  const opened = w.handle.internal.contradiction.open({
    ...scope(), opKey: op('contra-open'), recordIds: [a, b],
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const contradictionId = opened.contradictionId;
  assert.equal(w.repo.getRecord(a).state, 'disputed');
  assert.equal(w.repo.getRecord(b).state, 'disputed');

  const actions = [{
    type: 'resolveContradiction',
    contradictionId,
    resolution: 'superseded',
    winnerRecordId: b,
  }];
  const dry = w.handle.consolidate({ ...scope(), dryRun: true, actions, now: T0 });
  assert.equal(dry.ok, true, JSON.stringify(dry));
  assert.deepEqual(dry.contradictions, [contradictionId]);
  const applied = w.handle.consolidate({
    ...scope(), opKey: op('contra-apply'), baseRevision: dry.revision, actions, now: T0,
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(w.repo.getRecord(a).state, 'superseded');
  assert.equal(w.repo.getRecord(a).supersededBy, b);
  assert.equal(w.repo.getRecord(b).supersedes, a);
  assert.equal(w.repo.getContradiction(contradictionId).state, 'resolved');
  assert.equal(w.repo.getContradiction(contradictionId).resolution, 'superseded');
  assert.deepEqual(w.repo.listRecordEvidence(a), [evA]);
  assert.deepEqual(w.repo.listRecordEvidence(b), [evB]);

  const recalled = await w.handle.recall({ ...scope(), query: '渡鸦', topK: 8 });
  assert.deepEqual(hitIds(recalled), [b]);

  const rolled = w.handle.consolidate({
    ...scope(), mode: 'rollback', changeSetId: applied.changeSetId, revision: '1', opKey: op('contra-roll'),
  });
  assert.equal(rolled.ok, true, JSON.stringify(rolled));
  assert.equal(w.repo.getRecord(a).state, 'disputed');
  assert.equal(w.repo.getRecord(b).state, 'disputed');
  assert.equal(w.repo.getRecord(a).supersededBy, null);
  assert.equal(w.repo.getRecord(b).supersedes, null);
  const c = w.repo.getContradiction(contradictionId);
  assert.equal(c.state, 'open');
  assert.equal(c.resolution, null);
});

// ---------------------------------------------------------------------------
// cleanup tombstone is untouchable through the wired handle too
// ---------------------------------------------------------------------------

test('M2-01 wiring: a cleanup-forgotten/tombstoned record is refused by handle rollback and never revived', (t) => {
  const w = makeWorld(t);
  const due = addRecord(w.repo, { expiresAt: PAST });
  syncIndex(w.handle);
  const dry = w.handle.consolidate({
    ...scope(), dryRun: true, actions: [{ type: 'expire', recordId: due }], now: T0,
  });
  const applied = w.handle.consolidate({
    ...scope(), opKey: op('tombstone-expire'), baseRevision: dry.revision,
    actions: [{ type: 'expire', recordId: due }], now: T0,
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(w.repo.getRecord(due).state, 'expired');

  w.repo.transaction((tx) => {
    tx.updateRecord(due, { state: 'forgotten', gist: '', herWords: null, updatedAt: T0 });
    tx.insertTombstone({ recordId: due, action: 'forget', at: T0, reasonHash: null });
  });
  const tombstoneBefore = w.repo.getTombstone(due);
  const forgottenBefore = w.repo.getRecord(due);
  const rolled = w.handle.consolidate({
    ...scope(), mode: 'rollback', changeSetId: applied.changeSetId, revision: '1', opKey: op('tombstone-roll'),
  });
  assert.equal(rolled.ok, false);
  assert.equal(rolled.code, 'STALE');
  assert.deepEqual(w.repo.getRecord(due), forgottenBefore);
  assert.deepEqual(w.repo.getTombstone(due), tombstoneBefore);
  assert.equal(w.repo.getRecord(due).state, 'forgotten');
  assert.equal(w.repo.getRecord(due).herWords, null);
  assert.equal(w.handle.internal.consolidate.getRevision(scope()), '1');
});
