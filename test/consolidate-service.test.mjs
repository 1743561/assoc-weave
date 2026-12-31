import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Repository } from '../src/storage/repository.mjs';
import {
  createConsolidateService,
  CONSOLIDATE_AUDIT,
} from '../src/services/consolidate-service.mjs';
import { createContradictionService } from '../src/services/contradiction-service.mjs';
import { newCuriosityRecord } from '../src/core/lifecycle.mjs';
import { stableStringify } from '../src/core/idempotency.mjs';
import { POLICY_VERSION } from '../src/core/constants.mjs';

const NOW = '2026-12-27T04:00:00.000Z';
const PAST = '2026-12-01T00:00:00.000Z';
const FUTURE = '2027-06-01T00:00:00.000Z';
const IDENTITY = Object.freeze({
  ownerId: 'owner-1',
  sessionId: 'sess-1',
  channelId: 'owner:desk',
  generation: 'gen-1',
});

let idSeq = 0;
let opSeq = 0;

function nextId(prefix = 'id') {
  idSeq += 1;
  return `${prefix}_${idSeq}`;
}

function nextOp(label = 'op') {
  opSeq += 1;
  return `consolidate-${label}-${opSeq}`;
}

function makePlan(actions, extra = {}) {
  return { ...IDENTITY, actions, ...extra };
}

function makeHarness(t, options = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fm-m2-01-consolidate-'));
  const clock = { now: NOW };
  const repo = new Repository(path.join(dir, 'fish.sqlite'), { now: () => clock.now });
  const service = createConsolidateService({
    repository: repo,
    now: () => clock.now,
    ownerId: 'owner-1',
    ...options,
  });
  const contra = createContradictionService({ repository: repo, now: () => clock.now });
  t.after(() => {
    try {
      repo.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, clock, repo, service, contra };
}

function addRecord(repo, overrides = {}) {
  const id = overrides.id ?? nextId('rec');
  const record = newCuriosityRecord({
    id,
    now: NOW,
    gist: `gist:${id}`,
    herWords: `herWords:${id}`,
    ...overrides,
  });
  delete record.evidenceIds; // join table is not a record column
  repo.insertRecord(record);
  return id;
}

function addEvidence(repo, recordId) {
  const evidenceId = nextId('ev');
  const interestId = nextId('int');
  const questionId = nextId('q');
  const inquiryId = nextId('inq');
  repo.insertInterest({
    id: interestId,
    herWords: `interest-${interestId}`,
    whyInteresting: `why-${interestId}`,
    state: 'open',
    seenAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  });
  repo.insertQuestion({
    id: questionId,
    interestId,
    text: `question-${questionId}`,
    herWords: `question words ${questionId}`,
    gap: { known: [], missing: `missing-${questionId}`, guesses: [] },
    whyNow: 'now',
    origin: 'conversation',
    createdAt: NOW,
    updatedAt: NOW,
  });
  repo.insertInquiry({
    id: inquiryId,
    questionId,
    trigger: 'manual',
    state: 'done',
    policyVersion: POLICY_VERSION,
    startedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  });
  repo.insertEvidence({
    id: evidenceId,
    questionId,
    inquiryId,
    kind: 'said',
    quote: `quote-${evidenceId}`,
    accessedAt: NOW,
    verification: 'attested_by_her',
    credibility: 0.5,
    state: 'active',
    createdAt: NOW,
    updatedAt: NOW,
  });
  repo.linkRecordEvidence(recordId, evidenceId);
  return evidenceId;
}

function openContradiction(h, recordIds) {
  const res = h.contra.open({ opKey: nextOp('open'), recordIds });
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.contradictionId;
}

function dumpState(repo) {
  const db = repo.getRawConnection();
  const names = [
    'aw_record',
    'aw_record_evidence',
    'aw_contradiction',
    'aw_touch',
    'aw_association_edge',
    'aw_audit',
    'aw_meta',
    'aw_idempotency',
    'aw_evidence',
  ];
  const out = {};
  for (const name of names) {
    out[name] = db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all();
  }
  return JSON.parse(JSON.stringify(out));
}

function tableRows(repo, table) {
  return JSON.parse(JSON.stringify(
    repo.getRawConnection().prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
  ));
}

function countRows(repo, table) {
  return repo.getRawConnection().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
}

function digestText(text) {
  return createHash('sha256').update(stableStringify(text)).digest('hex');
}

function auditText(repo) {
  return JSON.stringify(repo.findAudits({}));
}

// ---------------------------------------------------------------------------
// dry-run
// ---------------------------------------------------------------------------

test('M2-01: dryRun previews merge + expire and writes absolutely nothing (revision stays 0)', (t) => {
  const h = makeHarness(t);
  const keep = addRecord(h.repo);
  const member = addRecord(h.repo);
  addEvidence(h.repo, member);
  const due = addRecord(h.repo, { expiresAt: PAST });
  const before = dumpState(h.repo);

  const plan = makePlan([
    { type: 'merge', keepId: keep, memberIds: [member] },
    { type: 'expire', recordId: due },
  ]);
  const dry = h.service.dryRun(plan);
  assert.equal(dry.ok, true, JSON.stringify(dry));
  assert.equal(dry.dryRun, true);
  assert.equal(dry.revision, '0');
  assert.deepEqual(dry.merged, [member]);
  assert.deepEqual(dry.expired, [due]);
  assert.equal(dry.counts.mergedRecords, 1);
  assert.equal(dry.counts.expired, 1);
  assert.equal(dry.counts.evidenceLinksAdded, 1);
  assert.equal(h.service.getRevision(), '0');
  assert.deepEqual(dumpState(h.repo), before, 'dryRun must not persist a single row');

  const dry2 = h.service.dryRun(plan);
  assert.equal(dry2.ok, true);
  assert.equal(dry2.planHash, dry.planHash);
  assert.deepEqual(dumpState(h.repo), before);

  const stale = h.service.dryRun({ ...plan, baseRevision: '999' });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'STALE');
  assert.deepEqual(dumpState(h.repo), before);

  // A dry-run on an invalid plan is a clean failure and still writes nothing.
  const bad = h.service.dryRun(makePlan([{ type: 'expire', recordId: keep }]));
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'INVALID');
  assert.deepEqual(dumpState(h.repo), before);
});

test('M2-01: empty action list / unknown action type is INVALID', (t) => {
  const h = makeHarness(t);
  const before = dumpState(h.repo);
  assert.equal(h.service.dryRun(makePlan([])).code, 'INVALID');
  assert.equal(h.service.dryRun(makePlan([{ type: 'nonsense' }])).code, 'INVALID');
  assert.equal(h.service.apply(makePlan([{ type: 'nonsense' }], { opKey: nextOp() })).ok, false);
  assert.deepEqual(dumpState(h.repo), before);
});

// ---------------------------------------------------------------------------
// merge
// ---------------------------------------------------------------------------

test('M2-01: merge dedupes, preserves every herWords + evidence, keeps confidence and never touches/edges', (t) => {
  const h = makeHarness(t);
  const keep = addRecord(h.repo, {
    herWords: 'keep her words',
    gist: 'keep gist',
    confidence: 0.5,
    importance: 0.4,
    storageStrength: 0.6,
    retrievalStrength: 0.7,
    curiosityState: 'cooling',
    touchCount: 3,
    touchKinds: ['explore'],
  });
  const m1 = addRecord(h.repo, { herWords: 'duplicate one', gist: 'dup gist one', confidence: 0.5 });
  const m2 = addRecord(h.repo, { herWords: 'duplicate two', gist: 'dup gist two', confidence: 0.45 });
  const eKeep = addEvidence(h.repo, keep);
  const e1 = addEvidence(h.repo, m1);
  const e2 = addEvidence(h.repo, m2);

  const edge = {
    id: nextId('edge'),
    fromRecordId: keep,
    toRecordId: m1,
    relation: 'thematic',
    why: 'an existing edge that must not get stronger',
    strength: 0.5,
    coActivationCount: 2,
    lastActivatedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  };
  h.repo.insertAssociationEdge(edge);
  const edgeBefore = h.repo.getAssociationEdge(edge.id);
  const keepBefore = h.repo.getRecord(keep);
  const m1Before = h.repo.getRecord(m1);
  const m2Before = h.repo.getRecord(m2);
  const touchRowsBefore = tableRows(h.repo, 'aw_touch');
  const recordsBefore = countRows(h.repo, 'aw_record');
  const evidenceRowsBefore = tableRows(h.repo, 'aw_evidence');

  const plan = makePlan([{ type: 'merge', keepId: keep, memberIds: [m1, m2] }]);
  const dry = h.service.dryRun(plan);
  assert.equal(dry.ok, true, JSON.stringify(dry));
  const applied = h.service.apply({
    ...plan,
    baseRevision: dry.revision,
    opKey: nextOp('merge'),
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.replayed, false);
  assert.equal(applied.revision, '1');
  assert.deepEqual(applied.merged, [m1, m2]);
  assert.deepEqual(applied.mergedGroups, [{ keepId: keep, memberIds: [m1, m2] }]);

  const keepAfter = h.repo.getRecord(keep);
  const m1After = h.repo.getRecord(m1);
  const m2After = h.repo.getRecord(m2);
  assert.equal(m1After.state, 'superseded');
  assert.equal(m1After.supersededBy, keep);
  assert.equal(m2After.state, 'superseded');
  assert.equal(m2After.supersededBy, keep);
  assert.equal(keepAfter.state, keepBefore.state);
  assert.equal(keepAfter.supersedes, keepBefore.supersedes);
  assert.equal(keepAfter.supersededBy, keepBefore.supersededBy);
  assert.equal(keepAfter.gist, 'keep gist');
  assert.equal(keepAfter.herWords, 'keep her words');
  assert.equal(keepAfter.confidence, 0.5, 'merge never recalculates confidence');
  assert.equal(m1After.confidence, 0.5);
  assert.equal(m2After.confidence, 0.45);
  assert.equal(m1After.herWords, m1Before.herWords);
  assert.equal(m2After.herWords, m2Before.herWords);
  assert.equal(m1After.gist, m1Before.gist);
  assert.equal(m2After.gist, m2Before.gist);

  // No touch fields / no strength / no curiosity state changed on any row.
  for (const [beforeRow, afterRow] of [
    [keepBefore, keepAfter],
    [m1Before, m1After],
    [m2Before, m2After],
  ]) {
    assert.equal(afterRow.touchCount, beforeRow.touchCount);
    assert.equal(afterRow.lastTouchedAt, beforeRow.lastTouchedAt);
    assert.deepEqual(afterRow.touchKinds, beforeRow.touchKinds);
    assert.equal(afterRow.curiosityState, beforeRow.curiosityState);
    assert.equal(afterRow.storageStrength, beforeRow.storageStrength);
    assert.equal(afterRow.retrievalStrength, beforeRow.retrievalStrength);
  }
  assert.deepEqual(tableRows(h.repo, 'aw_touch'), touchRowsBefore);
  assert.equal(countRows(h.repo, 'aw_touch'), 0);

  // Evidence: union on the survivor, original links intact on absorbed rows.
  assert.deepEqual(h.repo.listRecordEvidence(keep).sort(), [eKeep, e1, e2].sort());
  assert.deepEqual(h.repo.listRecordEvidence(m1), [e1]);
  assert.deepEqual(h.repo.listRecordEvidence(m2), [e2]);
  assert.deepEqual(tableRows(h.repo, 'aw_evidence'), evidenceRowsBefore);
  assert.equal(countRows(h.repo, 'aw_record'), recordsBefore);
  assert.equal(
    h.repo.getRawConnection().prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND lower(name) LIKE '%belief%'").get().n,
    0,
  );

  // Existing edge is byte-for-byte untouched and no edge was created.
  assert.deepEqual(h.repo.getAssociationEdge(edge.id), edgeBefore);
  assert.equal(h.repo.findAssociationEdges({}).length, 1);

  // The change-set ledger records only digests of the original herWords.
  const group = applied.changeSet.groups[0];
  assert.deepEqual(
    group.records.map((entry) => entry.herWordsDigest),
    [digestText('keep her words'), digestText('duplicate one'), digestText('duplicate two')],
  );
  assert.deepEqual(group.mergedEvidenceIds.sort(), [eKeep, e1, e2].sort());

  // Audit notes never carry body text.
  assert.equal(auditText(h.repo).includes('keep her words'), false);
  assert.equal(auditText(h.repo).includes('duplicate one'), false);
  assert.equal(h.repo.findAudits({ action: CONSOLIDATE_AUDIT.RECORD_MERGED }).length, 2);
  assert.equal(h.repo.findAudits({ action: CONSOLIDATE_AUDIT.RECORD_EVIDENCE_LINKED }).length, 2);
  assert.equal(h.repo.findAudits({ action: CONSOLIDATE_AUDIT.CHANGE_SET_APPLIED }).length, 1);

  const verified = h.service.verifyChangeSet(applied.changeSetId);
  assert.equal(verified.ok, true);
  assert.equal(verified.verified, true);
  assert.equal(verified.status, 'applied');
});

test('M2-01: merge refuses cross-scope/sensitivity, forgotten/tombstoned rows and leaves state untouched', (t) => {
  const h = makeHarness(t);
  const keep = addRecord(h.repo);
  const otherScope = addRecord(h.repo, { scope: 'group:elsewhere' });
  const otherSensitivity = addRecord(h.repo, { sensitivity: 'health' });
  const forgotten = addRecord(h.repo, { state: 'forgotten' });
  const tombstoned = addRecord(h.repo);
  h.repo.insertTombstone({ recordId: tombstoned, action: 'forget', at: NOW, reasonHash: null });
  const before = dumpState(h.repo);

  const cases = [otherScope, otherSensitivity, forgotten, tombstoned];
  for (const member of cases) {
    const res = h.service.dryRun(makePlan([{ type: 'merge', keepId: keep, memberIds: [member] }]));
    assert.equal(res.ok, false, `merge with ${member} must be refused`);
    assert.ok(res.code === 'INVALID' || res.code === 'STALE', JSON.stringify(res));
  }
  assert.deepEqual(dumpState(h.repo), before);
});

// ---------------------------------------------------------------------------
// expire
// ---------------------------------------------------------------------------

test('M2-01: expire only accepts due rows and preserves confidence/touch/evidence', (t) => {
  const h = makeHarness(t);
  const dueByExpires = addRecord(h.repo, {
    expiresAt: PAST,
    state: 'active',
    confidence: 0.7,
    touchCount: 1,
    curiosityState: 'cooling',
  });
  const dueByValidTo = addRecord(h.repo, { validTo: PAST });
  const later = addRecord(h.repo, { expiresAt: FUTURE });
  const ev = addEvidence(h.repo, dueByExpires);
  const beforeRows = {
    a: h.repo.getRecord(dueByExpires),
    b: h.repo.getRecord(dueByValidTo),
    c: h.repo.getRecord(later),
  };

  const plan = makePlan([{ type: 'expire', recordIds: [dueByExpires, dueByValidTo] }]);
  const dry = h.service.dryRun(plan);
  assert.equal(dry.ok, true, JSON.stringify(dry));
  assert.deepEqual(dry.expired, [dueByExpires, dueByValidTo]);
  const applied = h.service.apply({ ...plan, baseRevision: dry.revision, opKey: nextOp('expire') });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.deepEqual(applied.expired, [dueByExpires, dueByValidTo]);

  const a = h.repo.getRecord(dueByExpires);
  assert.equal(a.state, 'expired');
  assert.equal(a.confidence, beforeRows.a.confidence);
  assert.equal(a.expiresAt, beforeRows.a.expiresAt);
  assert.equal(a.touchCount, beforeRows.a.touchCount);
  assert.deepEqual(a.touchKinds, beforeRows.a.touchKinds);
  assert.equal(a.lastTouchedAt, beforeRows.a.lastTouchedAt);
  assert.equal(a.curiosityState, beforeRows.a.curiosityState);
  assert.equal(h.repo.getRecord(dueByValidTo).state, 'expired');
  assert.equal(h.repo.getRecord(later).state, beforeRows.c.state);
  assert.deepEqual(h.repo.listRecordEvidence(dueByExpires), [ev]);
  assert.deepEqual(tableRows(h.repo, 'aw_touch'), []);

  const notDue = h.service.dryRun(makePlan([{ type: 'expire', recordId: later }]));
  assert.equal(notDue.ok, false);
  assert.equal(notDue.code, 'INVALID');
  assert.equal(h.repo.getRecord(later).state, beforeRows.c.state);

  const again = h.service.dryRun(makePlan([{ type: 'expire', recordId: dueByExpires }]));
  assert.equal(again.ok, false);
  assert.equal(again.code, 'STALE');
});

// ---------------------------------------------------------------------------
// supersede
// ---------------------------------------------------------------------------

test('M2-01: supersede wires supersededBy + supersedes in one apply, unchanged confidence', (t) => {
  const h = makeHarness(t);
  const oldRecord = addRecord(h.repo, { state: 'provisional', confidence: 0.4, herWords: 'old words' });
  const nextRecord = addRecord(h.repo, { state: 'active', confidence: 0.7, herWords: 'new words' });
  const evOld = addEvidence(h.repo, oldRecord);
  const evNew = addEvidence(h.repo, nextRecord);

  const plan = makePlan([{ type: 'supersede', recordId: oldRecord, supersededBy: nextRecord }]);
  const dry = h.service.dryRun(plan);
  assert.equal(dry.ok, true, JSON.stringify(dry));
  assert.deepEqual(dry.superseded, [{ from: oldRecord, to: nextRecord }]);
  const applied = h.service.apply({ ...plan, baseRevision: dry.revision, opKey: nextOp('supersede') });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.deepEqual(applied.superseded, [{ from: oldRecord, to: nextRecord }]);

  const oldAfter = h.repo.getRecord(oldRecord);
  const nextAfter = h.repo.getRecord(nextRecord);
  assert.equal(oldAfter.state, 'superseded');
  assert.equal(oldAfter.supersededBy, nextRecord);
  assert.equal(nextAfter.supersedes, oldRecord);
  assert.equal(nextAfter.state, 'active');
  assert.equal(oldAfter.confidence, 0.4);
  assert.equal(nextAfter.confidence, 0.7);
  assert.equal(oldAfter.herWords, 'old words');
  assert.equal(nextAfter.herWords, 'new words');
  assert.deepEqual(h.repo.listRecordEvidence(oldRecord), [evOld]);
  assert.deepEqual(h.repo.listRecordEvidence(nextRecord), [evNew]);

  // A second fresh plan against the already-superseded state is refused.
  const again = h.service.dryRun(makePlan([
    { type: 'supersede', recordId: oldRecord, supersededBy: nextRecord },
  ]));
  assert.equal(again.ok, false);
  assert.equal(again.code, 'STALE');

  // A record that is already superseded by someone else cannot be re-targeted.
  const third = addRecord(h.repo);
  const conflict = h.service.dryRun(makePlan([
    { type: 'supersede', recordId: oldRecord, supersededBy: third },
  ]));
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'INVALID');
});

// ---------------------------------------------------------------------------
// contradiction resolutions
// ---------------------------------------------------------------------------

function conflictPair(h, { states = ['active', 'active'] } = {}) {
  const a = addRecord(h.repo, { state: states[0] });
  const b = addRecord(h.repo, { state: states[1] });
  const evA = addEvidence(h.repo, a);
  const evB = addEvidence(h.repo, b);
  const contradictionId = openContradiction(h, [a, b]);
  assert.equal(h.repo.getRecord(a).state, 'disputed');
  assert.equal(h.repo.getRecord(b).state, 'disputed');
  return { a, b, evA, evB, contradictionId };
}

test('M2-01: resolveContradiction(superseded) restores the winner under the current-evidence clamp, supersedes the loser, lands resolution', (t) => {
  const h = makeHarness(t);
  const p = conflictPair(h);
  const beforeA = h.repo.getRecord(p.a);
  const beforeB = h.repo.getRecord(p.b);

  const plan = makePlan([{
    type: 'resolveContradiction',
    contradictionId: p.contradictionId,
    resolution: 'superseded',
    winnerRecordId: p.b,
  }]);
  const dry = h.service.dryRun(plan);
  assert.equal(dry.ok, true, JSON.stringify(dry));
  const applied = h.service.apply({ ...plan, baseRevision: dry.revision, opKey: nextOp('resolve') });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.deepEqual(applied.contradictions, [p.contradictionId]);

  const aAfter = h.repo.getRecord(p.a);
  const bAfter = h.repo.getRecord(p.b);
  const contradiction = h.repo.getContradiction(p.contradictionId);
  assert.equal(aAfter.state, 'superseded');
  assert.equal(aAfter.supersededBy, p.b);
  assert.equal(bAfter.state, 'provisional', 'attested-only evidence cannot re-earn active (B1 clamp)');
  assert.equal(bAfter.supersedes, p.a);
  assert.equal(contradiction.state, 'resolved');
  assert.equal(contradiction.resolution, 'superseded');
  assert.equal(aAfter.confidence, beforeA.confidence);
  assert.equal(bAfter.confidence, 0.5, 'restore re-computes confidence from the one attested row');
  assert.deepEqual(h.repo.listRecordEvidence(p.a), [p.evA]);
  assert.deepEqual(h.repo.listRecordEvidence(p.b), [p.evB]);
  assert.deepEqual(contradiction.recordIds, [p.a, p.b]);
  assert.deepEqual(contradiction.evidenceIds.sort(), [p.evA, p.evB].sort());
  assert.deepEqual(tableRows(h.repo, 'aw_touch'), []);
  assert.equal(h.repo.findAssociationEdges({}).length, 0);

  const again = h.service.dryRun(makePlan([{
    type: 'resolveContradiction',
    contradictionId: p.contradictionId,
    resolution: 'superseded',
    winnerRecordId: p.b,
  }]));
  assert.equal(again.ok, false);
  assert.equal(again.code, 'STALE');
});

test('M2-01: resolveContradiction(provisional) sets every disputed record provisional and resolves', (t) => {
  const h = makeHarness(t);
  const p = conflictPair(h);
  const plan = makePlan([{
    type: 'resolveContradiction',
    contradictionId: p.contradictionId,
    resolution: 'provisional',
  }]);
  const dry = h.service.dryRun(plan);
  assert.equal(dry.ok, true, JSON.stringify(dry));
  const applied = h.service.apply({ ...plan, baseRevision: dry.revision, opKey: nextOp('provisional') });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(h.repo.getRecord(p.a).state, 'provisional');
  assert.equal(h.repo.getRecord(p.b).state, 'provisional');
  const c = h.repo.getContradiction(p.contradictionId);
  assert.equal(c.state, 'resolved');
  assert.equal(c.resolution, 'provisional');
});

test('M2-01: resolveContradiction(retracted) retracts named side and restores the other under the current-evidence clamp', (t) => {
  const h = makeHarness(t);
  const p = conflictPair(h);
  const plan = makePlan([{
    type: 'resolveContradiction',
    contradictionId: p.contradictionId,
    resolution: 'retracted',
    retractedRecordIds: [p.a],
  }]);
  const dry = h.service.dryRun(plan);
  assert.equal(dry.ok, true, JSON.stringify(dry));
  const applied = h.service.apply({ ...plan, baseRevision: dry.revision, opKey: nextOp('retracted') });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(h.repo.getRecord(p.a).state, 'retracted');
  assert.equal(h.repo.getRecord(p.b).state, 'provisional', 'attested-only evidence cannot re-earn active (B1 clamp)');
  assert.equal(h.repo.getContradiction(p.contradictionId).resolution, 'retracted');
  assert.deepEqual(h.repo.listRecordEvidence(p.a), [p.evA]);
  assert.equal(h.repo.getRecord(p.a).confidence, 0.3);
});

test('M2-01: resolveContradiction(dismissed) restores both original states subject to current-evidence eligibility, no resolution value', (t) => {
  const h = makeHarness(t);
  const a = addRecord(h.repo, { state: 'provisional' });
  const b = addRecord(h.repo, { state: 'active' });
  const contradictionId = openContradiction(h, [a, b]);
  const plan = makePlan([{
    type: 'resolveContradiction',
    contradictionId,
    resolution: 'dismissed',
  }]);
  const dry = h.service.dryRun(plan);
  assert.equal(dry.ok, true, JSON.stringify(dry));
  const applied = h.service.apply({ ...plan, baseRevision: dry.revision, opKey: nextOp('dismissed') });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(h.repo.getRecord(a).state, 'provisional');
  assert.equal(h.repo.getRecord(b).state, 'provisional', 'active pre-state is a ceiling, not a grant');
  const c = h.repo.getContradiction(contradictionId);
  assert.equal(c.state, 'dismissed');
  assert.equal(c.resolution, null);
});

test('M2-01: resolveContradiction(needs_more) keeps records disputed/open; a later resolution still works', (t) => {
  const h = makeHarness(t);
  const p = conflictPair(h);
  const needsMore = makePlan([{
    type: 'resolveContradiction',
    contradictionId: p.contradictionId,
    resolution: 'needs_more',
  }]);
  const dry1 = h.service.dryRun(needsMore);
  assert.equal(dry1.ok, true, JSON.stringify(dry1));
  const a1 = h.service.apply({ ...needsMore, baseRevision: dry1.revision, opKey: nextOp('needs-more') });
  assert.equal(a1.ok, true, JSON.stringify(a1));
  let c = h.repo.getContradiction(p.contradictionId);
  assert.equal(c.state, 'open');
  assert.equal(c.resolution, 'needs_more');
  assert.equal(h.repo.getRecord(p.a).state, 'disputed');
  assert.equal(h.repo.getRecord(p.b).state, 'disputed');

  const later = makePlan([{
    type: 'resolveContradiction',
    contradictionId: p.contradictionId,
    resolution: 'superseded',
    winnerRecordId: p.a,
  }]);
  const dry2 = h.service.dryRun({ ...later, baseRevision: a1.revision });
  assert.equal(dry2.ok, true, JSON.stringify(dry2));
  const a2 = h.service.apply({ ...later, baseRevision: dry2.revision, opKey: nextOp('resolve-after-needs-more') });
  assert.equal(a2.ok, true, JSON.stringify(a2));
  c = h.repo.getContradiction(p.contradictionId);
  assert.equal(c.state, 'resolved');
  assert.equal(c.resolution, 'superseded');
  assert.equal(h.repo.getRecord(p.a).state, 'provisional', 'attested-only evidence cannot re-earn active (B1 clamp)');
  assert.equal(h.repo.getRecord(p.b).state, 'superseded');
});

test('M2-01: resolveContradiction refuses a contradiction whose records are not disputed', (t) => {
  const h = makeHarness(t);
  const a = addRecord(h.repo, { state: 'active' });
  const b = addRecord(h.repo, { state: 'active' });
  h.repo.insertContradiction({
    id: nextId('contra'),
    questionId: null,
    state: 'open',
    resolution: null,
    followUpQuestionId: null,
    detectedAt: NOW,
    recordIds: [a, b],
    evidenceIds: [],
    createdAt: NOW,
    updatedAt: NOW,
  });
  const before = dumpState(h.repo);
  const res = h.service.dryRun(makePlan([{
    type: 'resolveContradiction',
    contradictionId: h.repo.findContradictions({})[0].id,
    resolution: 'dismissed',
  }]));
  assert.equal(res.ok, false);
  assert.equal(res.code, 'INVALID');
  assert.deepEqual(dumpState(h.repo), before);
});

// ---------------------------------------------------------------------------
// rollback
// ---------------------------------------------------------------------------

function seedMixed(h) {
  const keep = addRecord(h.repo);
  const member = addRecord(h.repo, { herWords: 'member her words' });
  const memberEvidence = addEvidence(h.repo, member);
  const due = addRecord(h.repo, { expiresAt: PAST });
  const oldRecord = addRecord(h.repo, { state: 'active' });
  const nextRecord = addRecord(h.repo, { state: 'provisional' });
  const a = addRecord(h.repo, { state: 'active' });
  const b = addRecord(h.repo, { state: 'active' });
  const evA = addEvidence(h.repo, a);
  const evB = addEvidence(h.repo, b);
  const contradictionId = openContradiction(h, [a, b]);
  return {
    keep, member, memberEvidence, due, oldRecord, nextRecord,
    a, b, evA, evB, contradictionId,
  };
}

function mixedPlan(seed) {
  return makePlan([
    { type: 'merge', keepId: seed.keep, memberIds: [seed.member] },
    { type: 'expire', recordId: seed.due },
    { type: 'supersede', recordId: seed.oldRecord, supersededBy: seed.nextRecord },
    {
      type: 'resolveContradiction',
      contradictionId: seed.contradictionId,
      resolution: 'superseded',
      winnerRecordId: seed.b,
    },
  ]);
}

test('M2-01: rollback restores the exact pre-apply records/links/contradiction and bumps revision', (t) => {
  const h = makeHarness(t);
  const seed = seedMixed(h);
  const before = dumpState(h.repo);
  const plan = mixedPlan(seed);
  const dry = h.service.dryRun(plan);
  assert.equal(dry.ok, true, JSON.stringify(dry));
  assert.ok(dry.counts.mergedRecords === 1 && dry.counts.expired === 1
    && dry.counts.superseded === 2 && dry.counts.contradictionsResolved === 1);

  const applied = h.service.apply({ ...plan, baseRevision: dry.revision, opKey: nextOp('mixed') });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.revision, '1');
  const after = dumpState(h.repo);
  assert.notDeepEqual(after.aw_record, before.aw_record);
  assert.equal(h.service.verifyChangeSet(applied.changeSetId).verified, true);
  assert.equal(h.repo.getRecord(seed.member).state, 'superseded');
  assert.equal(h.repo.getRecord(seed.a).state, 'superseded');
  assert.equal(h.repo.getRecord(seed.b).state, 'provisional', 'attested-only evidence cannot re-earn active (B1 clamp)');
  assert.ok(h.repo.listRecordEvidence(seed.keep).includes(seed.memberEvidence));

  const rolled = h.service.rollback(applied.changeSetId, {
    ...IDENTITY,
    revision: '1',
    opKey: nextOp('rollback'),
  });
  assert.equal(rolled.ok, true, JSON.stringify(rolled));
  assert.equal(rolled.revision, '2');
  assert.equal(rolled.changeSet.status, 'rolled_back');
  assert.equal(rolled.changeSet.rollbackRevision, '2');
  assert.deepEqual(rolled.restored, { records: 6, evidenceLinks: 1, contradictions: 1 });

  const restored = dumpState(h.repo);
  assert.deepEqual(restored.aw_record, before.aw_record, 'every record field is restored exactly');
  assert.deepEqual(restored.aw_record_evidence, before.aw_record_evidence);
  assert.deepEqual(restored.aw_contradiction, before.aw_contradiction);
  assert.deepEqual(restored.aw_touch, before.aw_touch);
  assert.deepEqual(restored.aw_association_edge, before.aw_association_edge);
  assert.deepEqual(restored.aw_evidence, before.aw_evidence);
  assert.equal(restored.aw_meta.find((row) => row.key === 'consolidate.revision').value, '2');

  const afterVerify = h.service.verifyChangeSet(applied.changeSetId);
  assert.equal(afterVerify.ok, true);
  assert.equal(afterVerify.status, 'rolled_back');
  assert.equal(afterVerify.verified, true);
  assert.equal(afterVerify.mismatches.length, 0);
  assert.equal(h.repo.findAudits({ action: CONSOLIDATE_AUDIT.CHANGE_SET_ROLLED_BACK }).length, 1);
  assert.equal(h.repo.findAudits({ action: CONSOLIDATE_AUDIT.RECORD_EVIDENCE_UNLINKED }).length, 1);
});

test('M2-01: rollback is LIFO (only the latest applied change set), checks revision, then works down the stack', (t) => {
  const h = makeHarness(t);
  const keep = addRecord(h.repo);
  const member = addRecord(h.repo);
  const due = addRecord(h.repo, { expiresAt: PAST });

  const dryA = h.service.dryRun(makePlan([{ type: 'merge', keepId: keep, memberIds: [member] }]));
  const a = h.service.apply({
    ...makePlan([{ type: 'merge', keepId: keep, memberIds: [member] }]),
    baseRevision: dryA.revision,
    opKey: nextOp('A'),
  });
  assert.equal(a.ok, true, JSON.stringify(a));
  const dryB = h.service.dryRun(makePlan([{ type: 'expire', recordId: due }]));
  const b = h.service.apply({
    ...makePlan([{ type: 'expire', recordId: due }]),
    baseRevision: dryB.revision,
    opKey: nextOp('B'),
  });
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.revision, '2');

  const beforeAnyRollback = dumpState(h.repo);
  const notTop = h.service.rollback(a.changeSetId, {
    ...IDENTITY, revision: '2', opKey: nextOp('not-top'),
  });
  assert.equal(notTop.ok, false);
  assert.equal(notTop.code, 'STALE');
  assert.deepEqual(dumpState(h.repo), beforeAnyRollback);

  const wrongRevision = h.service.rollback(b.changeSetId, {
    ...IDENTITY, revision: '1', opKey: nextOp('wrong-rev'),
  });
  assert.equal(wrongRevision.ok, false);
  assert.equal(wrongRevision.code, 'STALE');
  assert.deepEqual(dumpState(h.repo), beforeAnyRollback);

  const rolledB = h.service.rollback(b.changeSetId, {
    ...IDENTITY, revision: '2', opKey: nextOp('roll-B'),
  });
  assert.equal(rolledB.ok, true, JSON.stringify(rolledB));
  assert.equal(rolledB.revision, '3');
  assert.equal(h.repo.getRecord(due).state, 'provisional');

  const rolledA = h.service.rollback(a.changeSetId, {
    ...IDENTITY, revision: '3', opKey: nextOp('roll-A'),
  });
  assert.equal(rolledA.ok, true, JSON.stringify(rolledA));
  assert.equal(rolledA.revision, '4');
  assert.equal(h.repo.getRecord(member).state, 'provisional');
  assert.deepEqual(h.repo.listRecordEvidence(keep), []);
});

test('M2-01: rollback refuses a cleanup-forgotten record and never touches its tombstone/body', (t) => {
  const h = makeHarness(t);
  const due = addRecord(h.repo, { expiresAt: PAST });
  const plan = makePlan([{ type: 'expire', recordId: due }]);
  const dry = h.service.dryRun(plan);
  const applied = h.service.apply({ ...plan, baseRevision: dry.revision, opKey: nextOp('expire-for-cleanup') });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(h.repo.getRecord(due).state, 'expired');

  // Simulate cleanup's forget: state forgotten, body scrubbed, tombstone left.
  h.repo.transaction((tx) => {
    tx.updateRecord(due, { state: 'forgotten', gist: '', herWords: null, updatedAt: NOW });
    tx.insertTombstone({ recordId: due, action: 'forget', at: NOW, reasonHash: null });
  });
  const tombstoneBefore = h.repo.getTombstone(due);
  const forgottenBefore = h.repo.getRecord(due);
  const revisionBefore = h.service.getRevision();

  const rolled = h.service.rollback(applied.changeSetId, {
    ...IDENTITY, revision: '1', opKey: nextOp('rollback-after-forget'),
  });
  assert.equal(rolled.ok, false);
  assert.equal(rolled.code, 'STALE');
  assert.deepEqual(h.repo.getRecord(due), forgottenBefore);
  assert.deepEqual(h.repo.getTombstone(due), tombstoneBefore);
  assert.equal(h.repo.getRecord(due).state, 'forgotten');
  assert.equal(h.repo.getRecord(due).gist, '');
  assert.equal(h.repo.getRecord(due).herWords, null);
  assert.equal(h.service.getRevision(), revisionBefore);
  assert.equal(h.repo.findAudits({ action: CONSOLIDATE_AUDIT.CHANGE_SET_ROLLED_BACK }).length, 0);
});

test('M2-01: rollback refuses diverged state (STALE) and leaves everything untouched', (t) => {
  const h = makeHarness(t);
  const due = addRecord(h.repo, { expiresAt: PAST });
  const plan = makePlan([{ type: 'expire', recordId: due }]);
  const dry = h.service.dryRun(plan);
  const applied = h.service.apply({ ...plan, baseRevision: dry.revision, opKey: nextOp('expire-diverge') });
  assert.equal(applied.ok, true);

  h.repo.updateRecord(due, { state: 'provisional', updatedAt: NOW }); // another writer moved it
  const before = dumpState(h.repo);
  const rolled = h.service.rollback(applied.changeSetId, { ...IDENTITY, revision: '1', opKey: nextOp('rollback-diverge') });
  assert.equal(rolled.ok, false);
  assert.equal(rolled.code, 'STALE');
  assert.deepEqual(dumpState(h.repo), before);
});

test('M2-01: a rollback replay returns the old receipt without another revision bump; bare repeat is a no-op', (t) => {
  const h = makeHarness(t);
  const due = addRecord(h.repo, { expiresAt: PAST });
  const plan = makePlan([{ type: 'expire', recordId: due }]);
  const dry = h.service.dryRun(plan);
  const applied = h.service.apply({ ...plan, baseRevision: dry.revision, opKey: nextOp('expire-replay') });
  assert.equal(applied.ok, true);

  const rollbackOp = nextOp('rollback-replay');
  const first = h.service.rollback(applied.changeSetId, { ...IDENTITY, revision: '1', opKey: rollbackOp });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.revision, '2');
  const auditCount = countRows(h.repo, 'aw_audit');
  const second = h.service.rollback(applied.changeSetId, { ...IDENTITY, revision: '1', opKey: rollbackOp });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.replayed, true);
  assert.equal(second.revision, '2');
  assert.equal(h.service.getRevision(), '2');
  assert.equal(countRows(h.repo, 'aw_audit'), auditCount);

  const bare = h.service.rollback(applied.changeSetId, { ...IDENTITY });
  assert.equal(bare.ok, true, JSON.stringify(bare));
  assert.equal(bare.alreadyRolledBack, true);
  assert.equal(bare.revision, '2');
  assert.equal(h.service.getRevision(), '2');
  assert.equal(countRows(h.repo, 'aw_audit'), auditCount);
});

// ---------------------------------------------------------------------------
// idempotency / revision conflicts / atomicity
// ---------------------------------------------------------------------------

test('M2-01: same opKey + same plan replays without repeating effects; changed payload/old baseRevision is STALE', (t) => {
  const h = makeHarness(t);
  const keep = addRecord(h.repo);
  const member = addRecord(h.repo);
  addEvidence(h.repo, member);
  const extra = addRecord(h.repo, { expiresAt: PAST });

  const plan = makePlan([{ type: 'merge', keepId: keep, memberIds: [member] }]);
  const dry = h.service.dryRun(plan);
  assert.equal(dry.revision, '0');
  assert.equal(h.service.apply({ ...plan, opKey: nextOp('no-base') }).code, 'INVALID');

  const opKey = nextOp('apply-idem');
  const first = h.service.apply({ ...plan, baseRevision: dry.revision, opKey });
  assert.equal(first.ok, true, JSON.stringify(first));
  const stateAfterFirst = dumpState(h.repo);

  const replay = h.service.apply({ ...plan, baseRevision: dry.revision, opKey });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.changeSetId, first.changeSetId);
  assert.equal(replay.revision, '1');
  assert.deepEqual(dumpState(h.repo), stateAfterFirst, 'replay must not write anything');

  // Same opKey, different payload -> STALE (and no write).
  const conflict = h.service.apply({
    ...makePlan([{ type: 'expire', recordId: extra }]),
    baseRevision: dry.revision,
    opKey,
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'STALE');
  assert.deepEqual(dumpState(h.repo), stateAfterFirst);

  // A fresh opKey built on the same (now stale) baseRevision -> STALE.
  const staleBase = h.service.apply({ ...plan, baseRevision: '0', opKey: nextOp('stale-base') });
  assert.equal(staleBase.ok, false);
  assert.equal(staleBase.code, 'STALE');
  assert.deepEqual(dumpState(h.repo), stateAfterFirst);

  // A new dryRun sees the new revision and the remaining work can proceed.
  const dry2 = h.service.dryRun(makePlan([{ type: 'expire', recordId: extra }]));
  assert.equal(dry2.revision, '1');
  const second = h.service.apply({
    ...makePlan([{ type: 'expire', recordId: extra }]),
    baseRevision: dry2.revision,
    opKey: nextOp('apply-second'),
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.revision, '2');
  assert.equal(h.repo.getRecord(extra).state, 'expired');
});

test('M2-01: mid-batch validation failure rolls back earlier actions, audits and the opKey placeholder', (t) => {
  const h = makeHarness(t);
  const keep = addRecord(h.repo);
  const member = addRecord(h.repo);
  addEvidence(h.repo, member);
  const notDue = addRecord(h.repo, { expiresAt: FUTURE });
  const before = dumpState(h.repo);

  const opKey = nextOp('atomic-validation');
  const failing = h.service.apply({
    ...makePlan([
      { type: 'merge', keepId: keep, memberIds: [member] },
      { type: 'expire', recordId: notDue },
    ]),
    baseRevision: '0',
    opKey,
  });
  assert.equal(failing.ok, false);
  assert.equal(failing.code, 'INVALID');
  assert.deepEqual(dumpState(h.repo), before, 'nothing from the first action may survive');
  assert.equal(h.service.getRevision(), '0');
  assert.equal(h.repo.findAudits({ action: CONSOLIDATE_AUDIT.RECORD_MERGED }).length, 0);
  assert.equal(h.repo.getIdempotency(opKey), null);

  // The failed opKey is retryable with a corrected payload (placeholder rolled back).
  const retry = h.service.apply({
    ...makePlan([{ type: 'merge', keepId: keep, memberIds: [member] }]),
    baseRevision: '0',
    opKey,
  });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(h.repo.getRecord(member).state, 'superseded');
  assert.equal(h.service.getRevision(), '1');
});

test('M2-01: a thrown error in the middle of a batch rolls the whole batch back (UNAVAILABLE) and is retryable', (t) => {
  const h = makeHarness(t);
  const keep = addRecord(h.repo);
  const member = addRecord(h.repo);
  addEvidence(h.repo, member);
  const before = dumpState(h.repo);

  const plan = makePlan([{ type: 'merge', keepId: keep, memberIds: [member] }]);
  const dry = h.service.dryRun(plan);
  const originalLink = h.repo.linkRecordEvidence;
  h.repo.linkRecordEvidence = () => {
    throw new Error('injected link failure');
  };
  const failedOpKey = nextOp('inject');
  let failed;
  try {
    failed = h.service.apply({ ...plan, baseRevision: dry.revision, opKey: failedOpKey });
  } finally {
    h.repo.linkRecordEvidence = originalLink;
  }
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'UNAVAILABLE');
  assert.deepEqual(dumpState(h.repo), before, 'a mid-batch throw must roll back every write');
  assert.equal(h.service.getRevision(), '0');
  assert.equal(h.repo.getIdempotency(failedOpKey), null);

  const retry = h.service.apply({ ...plan, baseRevision: dry.revision, opKey: nextOp('after-inject') });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(h.repo.getRecord(member).state, 'superseded');
  assert.ok(h.repo.listRecordEvidence(keep).length === 1);
});

// ---------------------------------------------------------------------------
// permission / generation
// ---------------------------------------------------------------------------

test('M2-01: permission checks require owner/session/owner:desk and an enabled provider', (t) => {
  const h = makeHarness(t, { sessionId: 'sess-1' });
  const keep = addRecord(h.repo);
  const member = addRecord(h.repo);
  const plan = makePlan([{ type: 'merge', keepId: keep, memberIds: [member] }]);
  const dry = h.service.dryRun(plan);
  assert.equal(dry.ok, true, JSON.stringify(dry));
  const before = dumpState(h.repo);

  const wrongChannel = h.service.dryRun({ ...plan, channelId: 'group:1' });
  assert.equal(wrongChannel.ok, false);
  assert.equal(wrongChannel.code, 'NOT_OWNER');
  const wrongOwner = h.service.apply({ ...plan, ownerId: 'owner-2', baseRevision: dry.revision, opKey: nextOp('wrong-owner') });
  assert.equal(wrongOwner.code, 'NOT_OWNER');
  const wrongSession = h.service.apply({ ...plan, sessionId: 'sess-2', baseRevision: dry.revision, opKey: nextOp('wrong-session') });
  assert.equal(wrongSession.code, 'NOT_OWNER');
  const noGeneration = h.service.dryRun({ ...plan, generation: undefined });
  assert.equal(noGeneration.code, 'NOT_OWNER');
  const hNoPin = makeHarness(t);
  const k3 = addRecord(hNoPin.repo);
  const m3 = addRecord(hNoPin.repo);
  const noSession = hNoPin.service.dryRun({
    ...makePlan([{ type: 'merge', keepId: k3, memberIds: [m3] }]),
    sessionId: undefined,
  });
  assert.equal(noSession.code, 'NOT_OWNER');
  assert.deepEqual(dumpState(h.repo), before);

  const hDisabled = makeHarness(t, { isEnabled: () => false });
  const keep2 = addRecord(hDisabled.repo);
  const member2 = addRecord(hDisabled.repo);
  const disabled = hDisabled.service.dryRun(makePlan([{ type: 'merge', keepId: keep2, memberIds: [member2] }]));
  assert.equal(disabled.ok, false);
  assert.equal(disabled.code, 'NOT_OWNER');
  assert.equal(dumpState(hDisabled.repo).aw_record.filter((r) => r.state === 'superseded').length, 0);
});

test('M2-01: authorization generation rotation blocks stale apply/rollback (NOT_OWNER) and allows a fresh grant', (t) => {
  const token = { value: 'gen-1' };
  const h = makeHarness(t, { generation: () => token.value });
  const keep = addRecord(h.repo);
  const member = addRecord(h.repo);
  const due = addRecord(h.repo, { expiresAt: PAST });
  const plan = makePlan([{ type: 'merge', keepId: keep, memberIds: [member] }]);
  const dry = h.service.dryRun(plan);
  assert.equal(dry.ok, true, JSON.stringify(dry));
  const applied = h.service.apply({ ...plan, baseRevision: dry.revision, opKey: nextOp('gen-1-apply') });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.revision, '1');
  const before = dumpState(h.repo);

  token.value = 'gen-2';
  const staleApply = h.service.apply({
    ...makePlan([{ type: 'expire', recordId: due }]),
    baseRevision: '1',
    generation: 'gen-1',
    opKey: nextOp('old-gen'),
  });
  assert.equal(staleApply.ok, false);
  assert.equal(staleApply.code, 'NOT_OWNER');
  assert.deepEqual(dumpState(h.repo), before);
  assert.equal(h.service.getRevision(), '1');

  const oldGenRollback = h.service.rollback(applied.changeSetId, {
    ...IDENTITY, generation: 'gen-1', revision: '1', opKey: nextOp('roll-old-gen'),
  });
  assert.equal(oldGenRollback.ok, false);
  assert.equal(oldGenRollback.code, 'NOT_OWNER');

  // New generation is current, but the change set was authorized at gen-1:
  // the old authorization epoch must not be used to undo it.
  const newGenRollback = h.service.rollback(applied.changeSetId, {
    ...IDENTITY, generation: 'gen-2', revision: '1', opKey: nextOp('roll-new-gen'),
  });
  assert.equal(newGenRollback.ok, false);
  assert.equal(newGenRollback.code, 'NOT_OWNER');
  assert.equal(h.repo.getRecord(member).state, 'superseded');
  assert.equal(h.service.getRevision(), '1');

  // A fresh grant can preview and apply new work at its own generation.
  const freshDry = h.service.dryRun({
    ...makePlan([{ type: 'expire', recordId: due }]),
    generation: 'gen-2',
  });
  assert.equal(freshDry.ok, true, JSON.stringify(freshDry));
  const freshApply = h.service.apply({
    ...makePlan([{ type: 'expire', recordId: due }]),
    generation: 'gen-2',
    baseRevision: freshDry.revision,
    opKey: nextOp('new-gen'),
  });
  assert.equal(freshApply.ok, true, JSON.stringify(freshApply));
  assert.equal(freshApply.revision, '2');
  const freshRollback = h.service.rollback(freshApply.changeSetId, {
    ...IDENTITY, generation: 'gen-2', revision: '2', opKey: nextOp('roll-fresh-gen'),
  });
  assert.equal(freshRollback.ok, true, JSON.stringify(freshRollback));
  assert.equal(freshRollback.revision, '3');
  assert.equal(h.repo.getRecord(due).state, 'provisional');
});

test('M2-01: rollback from another session is refused (NOT_OWNER), without writing', (t) => {
  const h = makeHarness(t);
  const due = addRecord(h.repo, { expiresAt: PAST });
  const plan = makePlan([{ type: 'expire', recordId: due }]);
  const dry = h.service.dryRun(plan);
  const applied = h.service.apply({ ...plan, baseRevision: dry.revision, opKey: nextOp('expire-session') });
  assert.equal(applied.ok, true);
  const before = dumpState(h.repo);
  const res = h.service.rollback(applied.changeSetId, {
    ...IDENTITY, sessionId: 'sess-2', revision: '1', opKey: nextOp('roll-other-session'),
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'NOT_OWNER');
  assert.deepEqual(dumpState(h.repo), before);
});

test('M2-01: authorize callback verdict (allowed + generation) is rechecked on every call', (t) => {
  const current = { allowed: true, generation: 'gen-1' };
  const h = makeHarness(t, {
    ownerId: undefined,
    authorize: (req) => ({
      allowed: current.allowed && req.sessionId === 'sess-1',
      generation: current.generation,
    }),
  });
  const due = addRecord(h.repo, { expiresAt: PAST });
  const plan = makePlan([{ type: 'expire', recordId: due }]);
  const dry = h.service.dryRun(plan);
  assert.equal(dry.ok, true, JSON.stringify(dry));
  current.allowed = false;
  const denied = h.service.apply({ ...plan, baseRevision: dry.revision, opKey: nextOp('denied') });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'NOT_OWNER');
  assert.equal(h.service.getRevision(), '0');
  current.allowed = true;
  current.generation = 'gen-2';
  const stale = h.service.apply({ ...plan, baseRevision: dry.revision, opKey: nextOp('stale-gen-callback') });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'NOT_OWNER');
  assert.equal(h.service.getRevision(), '0');
});
