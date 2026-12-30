import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWriteService } from '../src/services/write-service.mjs';
import {
  createContradictionService,
  CONTRADICTION_AUDIT,
  CONTRADICTION_RESOLUTIONS,
} from '../src/services/contradiction-service.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { POLICY_VERSION } from '../src/core/constants.mjs';
import { createEvidenceLifecycleService } from '../src/services/evidence-lifecycle.mjs';

const NOW = '2026-12-27T04:00:00.000Z';
const JAN_10 = '2027-01-10T00:00:00.000Z';
const JAN_15 = '2027-01-15T00:00:00.000Z';
const FEB_01 = '2027-02-01T00:00:00.000Z';
const MAR_01 = '2027-03-01T00:00:00.000Z';
const MAR_02 = '2027-03-02T00:00:00.000Z';

let opSeq = 0;
let wordSeq = 0;
let evidenceSeq = 0;

function uniqueOp(label) {
  opSeq += 1;
  return `m1510-${label}-${opSeq}`;
}

function freshWords(label) {
  wordSeq += 1;
  return `${label}#${wordSeq}：渡鸦真的记得住人脸吗？我想知道能记多久。`;
}

function tableNames(repo) {
  return repo
    .getRawConnection()
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
}

/** Real Repository on a real temp SQLite file (not a fake, not :memory:). */
function makeHarness(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fm-m15-10-'));
  const clock = { now: NOW };
  const repo = new Repository(path.join(dir, 'fish.sqlite'), { now: () => clock.now });
  const write = createWriteService({ store: repo, now: () => clock.now });
  const contra = createContradictionService({ repository: repo, now: () => clock.now });
  t.after(() => {
    try {
      repo.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { repo, write, contra, clock, dir };
}

function buildAppraiseRequest(questionId, overrides = {}) {
  const {
    herWords = '原来能记好几年，不过实验只有 12 只鸟',
    gist = '渡鸦能记住人脸，实验记录持续数年',
    kind = 'semantic',
    ...rest
  } = overrides;
  return {
    opKey: uniqueOp('appraise'),
    questionId,
    herWords,
    curious: true,
    decision: 'commit',
    candidate: { kind, gist },
    ...rest,
  };
}

function addEvidence(h, questionId) {
  evidenceSeq += 1;
  const id = `ev_m1510_${evidenceSeq}`;
  h.repo.insertInquiry({
    id: `inquiry_${id}`,
    questionId,
    trigger: 'manual',
    state: 'done',
    policyVersion: POLICY_VERSION,
    startedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  });
  h.repo.insertEvidence({
    id,
    questionId,
    inquiryId: `inquiry_${id}`,
    kind: 'web',
    url: `https://example.test/${id}`,
    title: `title ${id}`,
    quote: `quote ${id}`,
    accessedAt: NOW,
    verification: 'attested_by_her',
    credibility: 0.5,
    state: 'active',
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

function addSnapshotEvidence(h, questionId) {
  evidenceSeq += 1;
  const id = `ev_snapshot_${evidenceSeq}`;
  h.repo.insertInquiry({
    id: `inquiry_${id}`,
    questionId,
    trigger: 'manual',
    state: 'done',
    policyVersion: POLICY_VERSION,
    startedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  });
  h.repo.insertEvidence({
    id,
    questionId,
    inquiryId: `inquiry_${id}`,
    kind: 'web',
    url: `https://example.test/${id}`,
    title: `title ${id}`,
    quote: `quote ${id}`,
    accessedAt: NOW,
    verification: 'snapshot_verified',
    snapshotHash: `hash_${id}`,
    snapshotRef: `ref_${id}`,
    credibility: 0.8,
    state: 'active',
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

function openQuestion(h, overrides = {}) {
  const herWords = overrides.herWords ?? freshWords('问题');
  const res = h.write.openQuestion({
    opKey: uniqueOp('open'),
    channelId: 'owner:desk',
    herWords,
    whyInteresting: `想弄明白：${herWords}`,
    gap: { known: ['渡鸦会认人'], missing: '能记多久', guesses: [] },
    whyNow: '这一轮她自己问起',
    ...overrides,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
}

function appraise(h, questionId, overrides = {}) {
  const request = buildAppraiseRequest(questionId, overrides);
  const res = h.write.appraiseAndCommit(request);
  assert.equal(res.ok, true, JSON.stringify(res));
  return Object.assign(res, { request });
}

function makeRecord(h, { label = '记录', gist, herWords, resolved = false } = {}) {
  const q = openQuestion(h, { herWords: freshWords(label) });
  const evidenceId = addEvidence(h, q.questionId);
  const res = appraise(h, q.questionId, {
    gist: gist ?? `${label}：渡鸦能记住人脸`,
    herWords: herWords ?? `原来${label}是这样`,
    resolved,
  });
  return {
    ...res,
    q: q.question,
    questionId: q.questionId,
    interest: q.interest,
    evidenceId,
  };
}

/**
 * Old record (provisional or forced active) -> new question/appraisal that
 * names the old record in conflictsWith. newResolved defaults to true, so
 * the new question and its Interest are `answered` (ready for a follow-up).
 */
function makeConflict(h, { oldState = null, newResolved = true, newEvidence = true } = {}) {
  const old = makeRecord(h, {
    label: '旧记录',
    gist: '渡鸦能记住人脸，实验记录持续数年',
  });
  if (oldState !== null) h.repo.updateRecord(old.recordId, { state: oldState });
  const newQ = openQuestion(h, { herWords: freshWords('新证据') });
  const newEvidenceId = newEvidence ? addEvidence(h, newQ.questionId) : null;
  const newRes = appraise(h, newQ.questionId, {
    gist: '渡鸦只能记住几个月的脸',
    herWords: '新证据说渡鸦只能记住几个月',
    resolved: newResolved,
    conflictsWith: [old.recordId],
  });
  assert.ok(newRes.contradictionId);
  return {
    h,
    old,
    oldRecordId: old.recordId,
    oldEvidenceId: old.evidenceId,
    newQ,
    newRes,
    newRecordId: newRes.recordId,
    newEvidenceId,
    contradictionId: newRes.contradictionId,
  };
}

/**
 * Old record legitimately active (two independent snapshot_verified rows,
 * confidence 0.7, activeEligible=true) conflicting with a fresh new record.
 */
function makeStrongConflict(h) {
  const oldQ = openQuestion(h, { herWords: freshWords('旧强证据') });
  const oldEvidenceIds = [
    addSnapshotEvidence(h, oldQ.questionId),
    addSnapshotEvidence(h, oldQ.questionId),
  ];
  const oldRes = appraise(h, oldQ.questionId, {
    gist: '有两条快照证据的旧主张',
    herWords: '有两条快照核实的旧证据',
  });
  assert.equal(oldRes.record.confidence, 0.7);
  assert.equal(oldRes.record.state, 'provisional'); // write-service allowActive=false default
  h.repo.updateRecord(oldRes.recordId, { state: 'active' });

  const newQ = openQuestion(h, { herWords: freshWords('新证据') });
  const newEvidenceId = addEvidence(h, newQ.questionId);
  const newRes = appraise(h, newQ.questionId, {
    gist: '只能记住几个月的新主张',
    herWords: '新证据说只能记几个月',
    resolved: true,
    conflictsWith: [oldRes.recordId],
  });
  assert.ok(newRes.contradictionId);
  assert.equal(h.repo.getRecord(oldRes.recordId).state, 'disputed');
  return {
    oldRecordId: oldRes.recordId,
    oldEvidenceIds,
    newRecordId: newRes.recordId,
    newEvidenceId,
    contradictionId: newRes.contradictionId,
  };
}

// ---------------------------------------------------------------------------
// conflict -> open + disputed
// ---------------------------------------------------------------------------

test('appraise conflict opens Contradiction(open), disputes both sides, preserves both evidence chains, writes no belief; replay is idempotent', (t) => {
  const h = makeHarness(t);
  const schemaBefore = tableNames(h.repo);
  const c = makeConflict(h);
  const contradiction = h.repo.getContradiction(c.contradictionId);

  assert.equal(contradiction.state, 'open');
  assert.equal(contradiction.resolution, null);
  assert.equal(contradiction.followUpQuestionId, null);
  assert.equal(contradiction.questionId, c.newQ.questionId);
  assert.equal(contradiction.detectedAt, NOW);
  assert.deepEqual(contradiction.recordIds, [c.newRecordId, c.oldRecordId]);
  assert.deepEqual(new Set(contradiction.evidenceIds), new Set([c.newEvidenceId, c.oldEvidenceId]));
  assert.equal(contradiction.evidenceIds.length, 2);

  // Both sides are disputed; the old claim was NOT overwritten and both rows exist.
  const oldRow = h.repo.getRecord(c.oldRecordId);
  assert.equal(oldRow.state, 'disputed');
  assert.equal(oldRow.gist, '渡鸦能记住人脸，实验记录持续数年');
  assert.equal(h.repo.getRecord(c.newRecordId).state, 'disputed');
  assert.equal(c.newRes.record.state, 'disputed');
  assert.equal(c.newRes.contradiction.state, 'open');
  assert.equal(h.repo.findRecords({}).length, 2);

  // Evidence survives on both sides; the contradiction carries the union.
  assert.deepEqual(h.repo.listRecordEvidence(c.oldRecordId), [c.oldEvidenceId]);
  assert.deepEqual(h.repo.listRecordEvidence(c.newRecordId), [c.newEvidenceId]);
  assert.equal(h.repo.getEvidence(c.oldEvidenceId).state, 'active');
  assert.equal(h.repo.getEvidence(c.newEvidenceId).state, 'active');
  assert.equal(h.repo.findEvidence({}).length, 2);

  const opened = h.repo.findAudits({ action: CONTRADICTION_AUDIT.CONTRADICTION_OPENED });
  assert.equal(opened.length, 1);
  assert.equal(opened[0].objectId, c.contradictionId);
  assert.ok(opened[0].afterHash);
  assert.equal(opened[0].actor, 'provider');

  const disputedOld = h.repo.findAudits({
    action: CONTRADICTION_AUDIT.RECORD_DISPUTED,
    objectId: c.oldRecordId,
  });
  const disputedNew = h.repo.findAudits({
    action: CONTRADICTION_AUDIT.RECORD_DISPUTED,
    objectId: c.newRecordId,
  });
  assert.equal(disputedOld.length, 1);
  assert.equal(disputedNew.length, 1);
  assert.match(disputedOld[0].note, /^from=provisional;to=disputed;contradictionId=/);
  assert.ok(disputedOld[0].beforeHash && disputedOld[0].afterHash);

  // No belief table (and no new table at all) was created.
  const schemaAfter = tableNames(h.repo);
  assert.deepEqual(schemaAfter, schemaBefore);
  assert.equal(schemaAfter.some((name) => /belief/i.test(name)), false);

  // Same opKey replays the stored receipt and writes no second contradiction/audit.
  const replay = h.write.appraiseAndCommit(c.newRes.request);
  assert.equal(replay.replayed, true);
  assert.equal(replay.contradictionId, c.contradictionId);
  assert.equal(replay.recordId, c.newRecordId);
  assert.equal(replay.contradiction.state, 'open');
  assert.equal(h.repo.findRecords({}).length, 2);
  assert.equal(h.repo.findContradictions({}).length, 1);
  assert.equal(h.repo.findAudits({ action: 'contradiction_opened' }).length, 1);
  assert.equal(h.repo.findAudits({ action: 'record_disputed' }).length, 2);
});

test('invalid conflictsWith is rejected atomically; a gate-failed appraise never opens a contradiction', (t) => {
  const h = makeHarness(t);
  const old = makeRecord(h, { label: '旧' });
  const q = openQuestion(h, {});
  const before = {
    records: h.repo.findRecords({}).length,
    appraisals: h.repo.findAppraisals({}).length,
    contradictions: h.repo.findContradictions({}).length,
  };

  const badRequest = buildAppraiseRequest(q.questionId, {
    conflictsWith: ['record_does_not_exist'],
  });
  const bad = h.write.appraiseAndCommit(badRequest);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'INVALID');
  assert.equal(h.repo.findRecords({}).length, before.records);
  assert.equal(h.repo.findAppraisals({}).length, before.appraisals);
  assert.equal(h.repo.findContradictions({}).length, before.contradictions);
  assert.equal(h.repo.getQuestion(q.questionId).state, 'open');
  assert.equal(h.repo.getIdempotency(badRequest.opKey), null);

  // A target that is no longer active/provisional cannot be disputed.
  h.repo.updateRecord(old.recordId, { state: 'superseded' });
  const badStateRequest = buildAppraiseRequest(q.questionId, {
    conflictsWith: [old.recordId],
  });
  const badState = h.write.appraiseAndCommit(badStateRequest);
  assert.equal(badState.ok, false);
  assert.equal(badState.code, 'INVALID');
  assert.equal(h.repo.findRecords({}).length, before.records);
  assert.equal(h.repo.findAppraisals({}).length, before.appraisals);
  assert.equal(h.repo.getIdempotency(badStateRequest.opKey), null);

  // Write gate rejection keeps Appraisal but never disputes / never conflicts.
  h.repo.updateRecord(old.recordId, { state: 'active' });
  const gated = h.write.appraiseAndCommit(buildAppraiseRequest(q.questionId, {
    curious: false,
    conflictsWith: [old.recordId],
  }));
  assert.equal(gated.ok, false);
  assert.equal(gated.code, 'NOT_CURIOUS');
  assert.equal(gated.contradictionId, undefined);
  assert.equal(h.repo.getRecord(old.recordId).state, 'active');
  assert.equal(h.repo.findContradictions({}).length, 0);
  assert.equal(h.repo.findAppraisals({}).length, before.appraisals + 1);
  assert.equal(h.repo.findRecords({}).length, before.records);
});

// ---------------------------------------------------------------------------
// resolutions: superseded / provisional / retracted / needs_more / dismissed
// ---------------------------------------------------------------------------

test('resolve superseded: losers become superseded with supersededBy, winner returns to its evidence state and gets supersedes', (t) => {
  const h = makeHarness(t);
  const c = makeConflict(h, { oldState: 'active' });
  const req = {
    opKey: uniqueOp('resolve'),
    contradictionId: c.contradictionId,
    resolution: 'superseded',
  };
  const res = h.contra.resolve(req);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.state, 'resolved');
  assert.equal(res.resolution, 'superseded');
  assert.equal(res.contradiction.state, 'resolved');
  assert.equal(res.contradiction.resolution, 'superseded');

  const newRow = h.repo.getRecord(c.newRecordId);
  const oldRow = h.repo.getRecord(c.oldRecordId);
  assert.equal(newRow.state, 'provisional');
  assert.equal(newRow.supersedes, c.oldRecordId);
  assert.equal(oldRow.state, 'superseded');
  assert.equal(oldRow.supersededBy, c.newRecordId);
  assert.equal(oldRow.gist, '渡鸦能记住人脸，实验记录持续数年');
  assert.equal(oldRow.herWords.startsWith('旧记录#'), false);
  assert.equal(h.repo.listRecordEvidence(c.oldRecordId).length, 1);
  assert.equal(h.repo.listRecordEvidence(c.newRecordId).length, 1);
  assert.equal(h.repo.findRecords({}).length, 2);

  assert.match(
    h.repo.findAudits({ action: 'record_disputed', objectId: c.oldRecordId })[0].note,
    /^from=active;to=disputed;/,
  );
  assert.equal(h.repo.findAudits({ action: 'record_superseded' }).length, 1);
  assert.equal(h.repo.findAudits({ action: 'contradiction_resolved' }).length, 1);
  assert.equal(h.repo.findAudits({ action: 'record_restored', objectId: c.newRecordId }).length, 1);

  const replay = h.contra.resolve(req);
  assert.equal(replay.replayed, true);
  assert.equal(replay.contradiction.state, 'resolved');
  const repeated = h.contra.resolve({ ...req, opKey: uniqueOp('resolve') });
  assert.equal(repeated.ok, true);
  assert.equal(repeated.unchanged, true);
  assert.equal(repeated.replayed, false);
  assert.equal(h.repo.findAudits({ action: 'contradiction_resolved' }).length, 1);

  const late = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c.contradictionId,
    resolution: 'provisional',
  });
  assert.equal(late.ok, false);
  assert.equal(late.code, 'INVALID');
  assert.equal(h.repo.getContradiction(c.contradictionId).state, 'resolved');
});

test('resolve provisional maps every disputed record to provisional and closes the contradiction', (t) => {
  const h = makeHarness(t);
  const c = makeConflict(h, { oldState: 'active' });
  const res = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c.contradictionId,
    resolution: 'provisional',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.state, 'resolved');
  assert.equal(res.resolution, 'provisional');
  assert.equal(h.repo.getRecord(c.oldRecordId).state, 'provisional');
  assert.equal(h.repo.getRecord(c.newRecordId).state, 'provisional');
  assert.equal(h.repo.findAudits({ action: 'record_state_changed' }).length, 2);
  assert.equal(h.repo.findAudits({ action: 'contradiction_resolved' }).length, 1);
  assert.equal(h.repo.findAudits({ action: 'record_superseded' }).length, 0);
  assert.equal(h.repo.findAudits({ action: 'record_retracted' }).length, 0);
  assert.deepEqual(h.repo.listRecordEvidence(c.oldRecordId), [c.oldEvidenceId]);
  assert.deepEqual(h.repo.listRecordEvidence(c.newRecordId), [c.newEvidenceId]);
});

test('resolve retracted: named bad record -> retracted, the other returns to its evidence state, evidence stays', (t) => {
  const h = makeHarness(t);
  const c = makeConflict(h, { oldState: 'active' });
  const bad = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c.contradictionId,
    resolution: 'retracted',
    retractedRecordIds: ['not-in-this-contradiction'],
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'INVALID');
  assert.equal(h.repo.getContradiction(c.contradictionId).state, 'open');
  assert.equal(h.repo.getRecord(c.oldRecordId).state, 'disputed');

  const res = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c.contradictionId,
    resolution: 'retracted',
    retractedRecordIds: [c.oldRecordId],
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.state, 'resolved');
  assert.equal(res.resolution, 'retracted');
  assert.equal(h.repo.getRecord(c.oldRecordId).state, 'retracted');
  assert.equal(h.repo.getRecord(c.newRecordId).state, 'provisional');
  assert.equal(h.repo.findAudits({ action: 'record_retracted' }).length, 1);
  assert.equal(h.repo.findAudits({ action: 'record_retracted' })[0].objectId, c.oldRecordId);
  assert.equal(h.repo.findAudits({ action: 'record_restored', objectId: c.newRecordId }).length, 1);
  assert.deepEqual(h.repo.listRecordEvidence(c.oldRecordId), [c.oldEvidenceId]);
  assert.equal(h.repo.getEvidence(c.oldEvidenceId).state, 'active');
  assert.equal(h.repo.getRecord(c.oldRecordId).gist, '渡鸦能记住人脸，实验记录持续数年');
});

test('resolve needs_more leaves the contradiction open and records disputed, then a later resolution closes it', (t) => {
  const h = makeHarness(t);
  const c = makeConflict(h);
  const req = {
    opKey: uniqueOp('resolve'),
    contradictionId: c.contradictionId,
    resolution: 'needs_more',
  };
  const res = h.contra.resolve(req);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.state, 'open');
  assert.equal(res.resolution, 'needs_more');
  assert.equal(h.repo.getContradiction(c.contradictionId).state, 'open');
  assert.equal(h.repo.getRecord(c.oldRecordId).state, 'disputed');
  assert.equal(h.repo.getRecord(c.newRecordId).state, 'disputed');
  assert.equal(h.repo.findAudits({ action: 'contradiction_needs_more' }).length, 1);

  const repeated = h.contra.resolve({ ...req, opKey: uniqueOp('resolve') });
  assert.equal(repeated.ok, true);
  assert.equal(repeated.unchanged, true);
  assert.equal(h.repo.findAudits({ action: 'contradiction_needs_more' }).length, 1);

  const closed = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c.contradictionId,
    resolution: 'provisional',
  });
  assert.equal(closed.ok, true);
  assert.equal(closed.state, 'resolved');
  assert.equal(closed.resolution, 'provisional');
  assert.equal(h.repo.getRecord(c.oldRecordId).state, 'provisional');
  assert.equal(h.repo.getRecord(c.newRecordId).state, 'provisional');
});

test('resolve dismissed restores each record to its pre-dispute state', (t) => {
  const h = makeHarness(t);
  const c = makeConflict(h, { oldState: 'active' });
  const res = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c.contradictionId,
    resolution: 'dismissed',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.state, 'dismissed');
  assert.equal(res.resolution, null);
  assert.equal(h.repo.getContradiction(c.contradictionId).state, 'dismissed');
  assert.equal(h.repo.getContradiction(c.contradictionId).resolution, null);
  // pre-dispute "active" was only the opening audit; the one attested evidence
  // cannot re-earn active under the current confidence rules → clamped.
  assert.equal(h.repo.getRecord(c.oldRecordId).state, 'provisional');
  assert.equal(h.repo.getRecord(c.newRecordId).state, 'provisional');
  assert.equal(h.repo.findAudits({ action: 'contradiction_dismissed' }).length, 1);
  assert.equal(h.repo.findAudits({ action: 'contradiction_resolved' }).length, 0);
  assert.equal(h.repo.listRecordEvidence(c.oldRecordId).length, 1);

  const same = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c.contradictionId,
    resolution: 'dismissed',
  });
  assert.equal(same.ok, true);
  assert.equal(same.unchanged, true);
  assert.equal(h.repo.findAudits({ action: 'contradiction_dismissed' }).length, 1);
});

// ---------------------------------------------------------------------------
// followUpQuestionId / reopen Interest + OpenQuestion without bypassing input limits
// ---------------------------------------------------------------------------

test('resolve(needs_more) with followUp creates a new OpenQuestion under the same Interest, reopens the answered Interest, and rejects invalid input without a receipt', (t) => {
  const h = makeHarness(t);
  const c = makeConflict(h); // newResolved: true -> new question + Interest are answered
  assert.equal(h.repo.getQuestion(c.newQ.questionId).state, 'answered');
  assert.equal(h.repo.getInterest(c.newQ.interest.id).state, 'answered');
  const questionCount = h.repo.findQuestions({}).length;

  const followUp = {
    herWords: '那片论文只有 12 只鸟，渡鸦到底能记多久？',
    gap: { known: ['研究有样本局限'], missing: '能记多久' },
    whyNow: '新证据与旧记录冲突，她还想继续查',
  };

  // Blank herWords must use the same NO_HER_WORDS gate; nothing may change.
  const blank = h.contra.resolve({
    opKey: uniqueOp('resolve-bad'),
    contradictionId: c.contradictionId,
    resolution: 'needs_more',
    followUp: { ...followUp, herWords: '   ' },
  });
  assert.equal(blank.ok, false);
  assert.equal(blank.code, 'NO_HER_WORDS');
  assert.equal(h.repo.getContradiction(c.contradictionId).state, 'open');
  assert.equal(h.repo.getContradiction(c.contradictionId).resolution, null);
  assert.equal(h.repo.findQuestions({}).length, questionCount);
  assert.equal(h.repo.getRecord(c.oldRecordId).state, 'disputed');
  assert.equal(h.repo.getInterest(c.newQ.interest.id).state, 'answered');

  // gap.missing is required exactly like open_question.
  const noGap = h.contra.resolve({
    opKey: uniqueOp('resolve-bad'),
    contradictionId: c.contradictionId,
    resolution: 'needs_more',
    followUp: { ...followUp, gap: { known: [] } },
  });
  assert.equal(noGap.ok, false);
  assert.equal(noGap.code, 'INVALID');
  assert.equal(h.repo.findQuestions({}).length, questionCount);

  const req = {
    opKey: uniqueOp('resolve'),
    contradictionId: c.contradictionId,
    resolution: 'needs_more',
    followUp,
  };
  const res = h.contra.resolve(req);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.state, 'open');
  assert.equal(res.resolution, 'needs_more');
  const q = res.followUpQuestion;
  assert.ok(q);
  assert.equal(q.state, 'open');
  assert.equal(q.interestId, c.newQ.interest.id);
  assert.notEqual(q.id, c.newQ.questionId);
  assert.equal(q.herWords, followUp.herWords);
  assert.equal(q.whyNow, followUp.whyNow);
  assert.deepEqual(q.gap, { known: ['研究有样本局限'], missing: '能记多久', guesses: [] });
  assert.equal(q.origin, 'conversation');
  assert.equal(res.contradiction.followUpQuestionId, q.id);
  assert.equal(res.followUpQuestionId, q.id);
  assert.equal(h.repo.getQuestion(c.newQ.questionId).state, 'answered');
  const interest = h.repo.getInterest(c.newQ.interest.id);
  assert.equal(interest.state, 'open');
  assert.equal(interest.reopenedFrom, c.newQ.questionId);
  assert.equal(h.repo.findQuestions({}).length, questionCount + 1);
  assert.equal(h.repo.findAudits({ action: 'question_reopened', objectId: q.id }).length, 1);
  assert.equal(
    h.repo.findAudits({ action: 'contradiction_follow_up_linked', objectId: c.contradictionId }).length,
    1,
  );

  // The linked follow-up survives the final resolution, and resolving still works.
  const closed = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c.contradictionId,
    resolution: 'provisional',
  });
  assert.equal(closed.ok, true);
  assert.equal(closed.followUpQuestionId, q.id);
  assert.equal(closed.contradiction.followUpQuestionId, q.id);
  assert.equal(closed.state, 'resolved');
  assert.equal(h.repo.getRecord(c.oldRecordId).state, 'provisional');
  assert.equal(h.repo.listRecordEvidence(c.oldRecordId).length, 1);
  assert.equal(h.repo.listRecordEvidence(c.newRecordId).length, 1);
});

test('openFollowUp uses the same open_question input limits, cannot link twice, and will not reopen an abandoned Interest', (t) => {
  const h = makeHarness(t);
  const c = makeConflict(h);
  const questionCount = h.repo.findQuestions({}).length;
  const interestId = c.newQ.interest.id;

  const blank = h.contra.openFollowUp({
    opKey: uniqueOp('follow'),
    contradictionId: c.contradictionId,
    herWords: '   ',
    gap: { missing: '能记多久' },
    whyNow: '想知道',
  });
  assert.equal(blank.ok, false);
  assert.equal(blank.code, 'NO_HER_WORDS');

  const noGap = h.contra.openFollowUp({
    opKey: uniqueOp('follow'),
    contradictionId: c.contradictionId,
    herWords: '渡鸦到底能记多久？',
    gap: { known: [] },
    whyNow: '想知道',
  });
  assert.equal(noGap.ok, false);
  assert.equal(noGap.code, 'INVALID');
  assert.equal(h.repo.findQuestions({}).length, questionCount);

  // Abandoned Interest is not silently walked back open.
  h.repo.updateInterest(interestId, { state: 'abandoned' });
  const abandoned = h.contra.openFollowUp({
    opKey: uniqueOp('follow'),
    contradictionId: c.contradictionId,
    herWords: '渡鸦到底能记多久？',
    gap: { missing: '能记多久' },
    whyNow: '想知道',
  });
  assert.equal(abandoned.ok, false);
  assert.equal(abandoned.code, 'INVALID');
  assert.equal(h.repo.findQuestions({}).length, questionCount);
  assert.equal(h.repo.getInterest(interestId).state, 'abandoned');
  h.repo.updateInterest(interestId, { state: 'answered' });

  const req = {
    opKey: uniqueOp('follow'),
    contradictionId: c.contradictionId,
    herWords: '渡鸦到底能记多久？',
    gap: { missing: '能记多久' },
    whyNow: '新矛盾让她又想查',
  };
  const res = h.contra.openFollowUp(req);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(res.followUpQuestionId);
  assert.equal(res.followUpQuestion.id, res.followUpQuestionId);
  assert.equal(res.followUpQuestion.interestId, interestId);
  assert.deepEqual(res.followUpQuestion.gap, { known: [], missing: '能记多久', guesses: [] });
  assert.equal(res.contradiction.followUpQuestionId, res.followUpQuestionId);
  assert.equal(res.contradiction.state, 'open');
  assert.equal(h.repo.getInterest(interestId).state, 'open');
  assert.equal(h.repo.getInterest(interestId).reopenedFrom, c.newQ.questionId);
  assert.equal(h.repo.findQuestions({}).length, questionCount + 1);

  const replay = h.contra.openFollowUp(req);
  assert.equal(replay.replayed, true);
  assert.equal(replay.followUpQuestionId, res.followUpQuestionId);
  const twice = h.contra.openFollowUp({ ...req, opKey: uniqueOp('follow') });
  assert.equal(twice.ok, false);
  assert.equal(twice.code, 'INVALID');
  assert.equal(h.repo.findQuestions({}).length, questionCount + 1);
});

// ---------------------------------------------------------------------------
// expiry + review restore
// ---------------------------------------------------------------------------

test('expireDue: expiresAt and validTo at <= now become expired with evidence/confidence intact; replay adds no audit', (t) => {
  const h = makeHarness(t);
  const r1 = makeRecord(h, { label: '到期expiresAt' });
  const r2 = makeRecord(h, { label: '到期validTo' });
  const r3 = makeRecord(h, { label: '未到期' });
  const pre1 = h.repo.getRecord(r1.recordId);
  h.repo.updateRecord(r1.recordId, { expiresAt: JAN_10 });
  h.repo.updateRecord(r2.recordId, { validTo: JAN_15 });
  h.repo.updateRecord(r3.recordId, { expiresAt: FEB_01 });

  h.clock.now = '2027-01-09T23:59:59.999Z';
  const noOpReq = { opKey: uniqueOp('expire-pre') };
  const pre = h.contra.expireDue(noOpReq);
  assert.equal(pre.ok, true);
  assert.deepEqual(pre.expiredIds, []);
  assert.equal(h.repo.getRecord(r1.recordId).state, 'provisional');
  assert.equal(h.repo.getIdempotency(noOpReq.opKey), null);

  h.clock.now = JAN_10; // deadline === now expires (inclusive)
  const req1 = { opKey: uniqueOp('expire') };
  const e1 = h.contra.expireDue(req1);
  assert.equal(e1.ok, true, JSON.stringify(e1));
  assert.deepEqual(e1.expiredIds, [r1.recordId]);
  assert.equal(h.repo.getRecord(r1.recordId).state, 'expired');
  assert.equal(h.repo.getRecord(r1.recordId).confidence, pre1.confidence);
  assert.equal(h.repo.getRecord(r1.recordId).gist, pre1.gist);
  assert.equal(h.repo.getRecord(r1.recordId).curiosityState, pre1.curiosityState);
  assert.deepEqual(h.repo.listRecordEvidence(r1.recordId), [r1.evidenceId]);
  assert.equal(h.repo.getEvidence(r1.evidenceId).state, 'active');
  assert.equal(h.repo.getRecord(r2.recordId).state, 'provisional');
  const expiredAudit = h.repo.findAudits({ action: CONTRADICTION_AUDIT.RECORD_EXPIRED });
  assert.equal(expiredAudit.length, 1);
  assert.equal(expiredAudit[0].objectId, r1.recordId);
  assert.match(expiredAudit[0].note, /^deadline=expiresAt;from=provisional;to=expired$/);
  assert.equal(expiredAudit[0].actor, 'provider');

  const replay = h.contra.expireDue(req1);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.expiredIds, [r1.recordId]);
  assert.equal(h.repo.findAudits({ action: 'record_expired' }).length, 1);

  h.clock.now = JAN_15; // validTo boundary
  const e2 = h.contra.expireDue({ opKey: uniqueOp('expire') });
  assert.equal(e2.ok, true);
  assert.deepEqual(e2.expiredIds, [r2.recordId]);
  assert.equal(h.repo.getRecord(r2.recordId).state, 'expired');
  assert.equal(h.repo.getRecord(r3.recordId).state, 'provisional');
  assert.deepEqual(h.repo.listRecordEvidence(r2.recordId), [r2.evidenceId]);
  assert.match(
    h.repo.findAudits({ action: 'record_expired', objectId: r2.recordId })[0].note,
    /^deadline=validTo;/,
  );

  // Once expired, another sweep with no due rows writes nothing and no audit.
  const auditCount = h.repo.findAudits({}).length;
  const e3 = h.contra.expireDue({ opKey: uniqueOp('expire') });
  assert.equal(e3.ok, true);
  assert.deepEqual(e3.expiredIds, []);
  assert.equal(h.repo.findAudits({}).length, auditCount);

  // Disputed records are not valid expiry targets in the design state machine.
  const c = makeConflict(h, { newResolved: false });
  h.repo.updateRecord(c.oldRecordId, { expiresAt: JAN_10 });
  h.clock.now = JAN_15;
  const e4 = h.contra.expireDue({ opKey: uniqueOp('expire') });
  assert.equal(e4.expiredIds.includes(c.oldRecordId), false);
  assert.equal(h.repo.getRecord(c.oldRecordId).state, 'disputed');
});

test('restore: expired -> provisional/active needs a review signal, renews the deadline, clears due old deadlines, keeps evidence', (t) => {
  const h = makeHarness(t);
  const r1 = makeRecord(h, { label: '待恢复provisional' });
  const r2 = makeRecord(h, { label: '待恢复active' });
  const r3 = makeRecord(h, { label: '待恢复新证据' });
  h.repo.updateRecord(r1.recordId, { expiresAt: JAN_10 });
  h.repo.updateRecord(r2.recordId, { validTo: JAN_10 });
  h.repo.updateRecord(r3.recordId, { expiresAt: JAN_10 });
  h.clock.now = JAN_15;
  const swept = h.contra.expireDue({ opKey: uniqueOp('expire') });
  assert.deepEqual(
    new Set(swept.expiredIds),
    new Set([r1.recordId, r2.recordId, r3.recordId]),
  );

  const noReviewReq = {
    opKey: uniqueOp('restore'),
    recordId: r1.recordId,
    state: 'provisional',
  };
  const noReview = h.contra.restore(noReviewReq);
  assert.equal(noReview.ok, false);
  assert.equal(noReview.code, 'INVALID');
  assert.equal(h.repo.getRecord(r1.recordId).state, 'expired');

  const restoreReq = { ...noReviewReq, reviewed: true, expiresAt: MAR_01 };
  const restored = h.contra.restore(restoreReq);
  assert.equal(restored.ok, true, JSON.stringify(restored));
  const r1Row = h.repo.getRecord(r1.recordId);
  assert.equal(r1Row.state, 'provisional');
  assert.equal(r1Row.expiresAt, MAR_01);
  assert.equal(r1Row.confidence, r1.record.confidence);
  assert.deepEqual(h.repo.listRecordEvidence(r1.recordId), [r1.evidenceId]);
  const restoreAudit = h.repo.findAudits({
    action: CONTRADICTION_AUDIT.RECORD_RESTORED,
    objectId: r1.recordId,
  });
  assert.equal(restoreAudit.length, 1);
  assert.match(restoreAudit[0].note, /^from=expired;to=provisional;reviewed=true;/);

  const replay = h.contra.restore(restoreReq);
  assert.equal(replay.replayed, true);
  assert.equal(replay.record.state, 'provisional');
  assert.equal(h.repo.findAudits({ action: 'record_restored', objectId: r1.recordId }).length, 1);

  // reviewRef is a review signal; the due validTo deadline is cleared.
  // With only one attested (not snapshot_verified) evidence row, active is
  // NOT earned: the requested active is clamped to provisional.
  const active = h.contra.restore({
    opKey: uniqueOp('restore'),
    recordId: r2.recordId,
    state: 'active',
    reviewRef: 'owner-msg-7',
  });
  assert.equal(active.ok, true, JSON.stringify(active));
  assert.equal(active.record.state, 'provisional');
  assert.equal(active.record.validTo, null);
  assert.deepEqual(active.record.evidenceIds, [r2.evidenceId]);

  // New evidence is itself a review signal and is linked in addition to old evidence.
  const newEvidenceId = addEvidence(h, r3.questionId);
  const byEvidence = h.contra.restore({
    opKey: uniqueOp('restore'),
    recordId: r3.recordId,
    evidenceIds: [newEvidenceId],
  });
  assert.equal(byEvidence.ok, true, JSON.stringify(byEvidence));
  assert.equal(byEvidence.record.state, 'provisional');
  assert.deepEqual(
    new Set(h.repo.listRecordEvidence(r3.recordId)),
    new Set([r3.evidenceId, newEvidenceId]),
  );
  assert.equal(byEvidence.record.evidenceIds.every((id) => typeof id === 'string'), true);

  // A renewed deadline expires again at its new boundary.
  h.clock.now = MAR_02;
  const again = h.contra.expireDue({ opKey: uniqueOp('expire') });
  assert.ok(again.expiredIds.includes(r1.recordId));
  assert.equal(h.repo.getRecord(r1.recordId).state, 'expired');
  assert.equal(h.repo.listRecordEvidence(r1.recordId).length, 1);
});

test('restore re-runs confidence eligibility: zero/attested evidence cannot go active, two snapshot_verified rows can, and stale evidence blocks active', (t) => {
  const h = makeHarness(t);
  const zeroQ = openQuestion(h, { herWords: freshWords('零证据') });
  const zero = appraise(h, zeroQ.questionId, {
    gist: '零证据的主张',
    herWords: '这条没有任何证据',
  });
  assert.deepEqual(zero.record.evidenceIds, []);
  assert.equal(zero.record.confidence, 0.3);

  const attested = makeRecord(h, { label: '只有attested' });
  const strongQ = openQuestion(h, { herWords: freshWords('强证据') });
  const strongEvidence1 = addSnapshotEvidence(h, strongQ.questionId);
  addSnapshotEvidence(h, strongQ.questionId);
  const strong = appraise(h, strongQ.questionId, {
    gist: '两条 snapshot_verified 的主张',
    herWords: '有两条快照核实证据',
  });
  assert.equal(strong.record.confidence, 0.7);
  assert.equal(strong.record.evidenceIds.length, 2);

  for (const made of [zero, attested, strong]) {
    h.repo.updateRecord(made.recordId, { expiresAt: JAN_10 });
  }
  h.clock.now = JAN_15;
  const swept = h.contra.expireDue({ opKey: uniqueOp('expire') });
  for (const made of [zero, attested, strong]) {
    assert.ok(swept.expiredIds.includes(made.recordId));
    assert.equal(h.repo.getRecord(made.recordId).state, 'expired');
  }

  // reviewed=true does NOT replace the active threshold.
  const zeroRestored = h.contra.restore({
    opKey: uniqueOp('restore'),
    recordId: zero.recordId,
    state: 'active',
    reviewed: true,
  });
  assert.equal(zeroRestored.ok, true, JSON.stringify(zeroRestored));
  assert.equal(zeroRestored.record.state, 'provisional');
  assert.equal(h.repo.getRecord(zero.recordId).confidence, 0.3);

  // attested_by_her only: countable for confidence 0.5 but never active-eligible.
  const attestedRestored = h.contra.restore({
    opKey: uniqueOp('restore'),
    recordId: attested.recordId,
    state: 'active',
    reviewed: true,
  });
  assert.equal(attestedRestored.ok, true);
  assert.equal(attestedRestored.record.state, 'provisional');

  // Two independent snapshot_verified rows reach the default 0.7 threshold.
  const strongRestored = h.contra.restore({
    opKey: uniqueOp('restore'),
    recordId: strong.recordId,
    state: 'active',
    reviewed: true,
  });
  assert.equal(strongRestored.ok, true, JSON.stringify(strongRestored));
  assert.equal(strongRestored.record.state, 'active');
  assert.equal(strongRestored.record.confidence, 0.7);

  // A staleAt-past strong row is excluded at the current `now`: active is lost.
  h.repo.updateRecord(strong.recordId, { expiresAt: JAN_10 });
  h.repo.updateEvidence(strongEvidence1, { staleAt: '2027-01-01T00:00:00.000Z' });
  const again = h.contra.expireDue({ opKey: uniqueOp('expire') });
  assert.ok(again.expiredIds.includes(strong.recordId));
  const staleRestored = h.contra.restore({
    opKey: uniqueOp('restore'),
    recordId: strong.recordId,
    state: 'active',
    reviewed: true,
  });
  assert.equal(staleRestored.ok, true);
  assert.equal(staleRestored.record.state, 'provisional');
  assert.equal(staleRestored.record.confidence, 0.5);
});

test('restore rejects already-linked, foreign-question, or stale evidence IDs as a new-evidence review signal', (t) => {
  const h = makeHarness(t);
  const record = makeRecord(h, { label: '旧证据复用' });
  h.repo.updateRecord(record.recordId, { expiresAt: JAN_10 });
  h.clock.now = JAN_15;
  const swept = h.contra.expireDue({ opKey: uniqueOp('expire') });
  assert.ok(swept.expiredIds.includes(record.recordId));
  const restoredAuditCount = h.repo.findAudits({ action: 'record_restored' }).length;

  // Already linked evidence is not NEW evidence.
  const reusedRequest = {
    opKey: uniqueOp('restore'),
    recordId: record.recordId,
    evidenceIds: [record.evidenceId],
  };
  const reused = h.contra.restore(reusedRequest);
  assert.equal(reused.ok, false);
  assert.equal(reused.code, 'INVALID');
  assert.equal(h.repo.getRecord(record.recordId).state, 'expired');
  assert.equal(h.repo.getIdempotency(reusedRequest.opKey), null);

  // Evidence from another question cannot be borrowed as the review signal.
  const otherQ = openQuestion(h, { herWords: freshWords('另一题') });
  const foreignId = addEvidence(h, otherQ.questionId);
  const foreign = h.contra.restore({
    opKey: uniqueOp('restore'),
    recordId: record.recordId,
    evidenceIds: [foreignId],
  });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.code, 'INVALID');
  assert.deepEqual(h.repo.listRecordEvidence(record.recordId), [record.evidenceId]);

  // New same-question evidence that is already stale is not valid either.
  const staleId = addEvidence(h, record.questionId);
  h.repo.updateEvidence(staleId, { staleAt: '2027-01-01T00:00:00.000Z' });
  const stale = h.contra.restore({
    opKey: uniqueOp('restore'),
    recordId: record.recordId,
    evidenceIds: [staleId],
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'INVALID');
  assert.equal(h.repo.findAudits({ action: 'record_restored' }).length, restoredAuditCount);

  // A genuinely new, same-question, active, un-stale evidence id is accepted.
  const freshId = addEvidence(h, record.questionId);
  const accepted = h.contra.restore({
    opKey: uniqueOp('restore'),
    recordId: record.recordId,
    evidenceIds: [freshId],
  });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.record.state, 'provisional');
  assert.deepEqual(
    new Set(h.repo.listRecordEvidence(record.recordId)),
    new Set([record.evidenceId, freshId]),
  );
});

// ---------------------------------------------------------------------------
// review fixes: disputed supersede, dismissed followUp, auto sweep
// ---------------------------------------------------------------------------

test('supersede refuses disputed records (either side) and an open contradiction remains resolvable', (t) => {
  const h = makeHarness(t);
  const c = makeConflict(h);
  const other = makeRecord(h, { label: '另一个' });
  for (const target of [c.oldRecordId, c.newRecordId]) {
    const rejected = h.contra.supersede({
      opKey: uniqueOp('supersede'),
      recordId: target,
      supersededBy: other.recordId,
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'INVALID');
    assert.equal(h.repo.getRecord(target).state, 'disputed');
  }
  // A disputed record cannot be the successor either.
  const rejectedSuccessor = h.contra.supersede({
    opKey: uniqueOp('supersede'),
    recordId: other.recordId,
    supersededBy: c.newRecordId,
  });
  assert.equal(rejectedSuccessor.ok, false);
  assert.equal(rejectedSuccessor.code, 'INVALID');
  assert.equal(h.repo.getContradiction(c.contradictionId).state, 'open');
  assert.equal(h.repo.findAudits({ action: 'record_superseded' }).length, 0);

  const closed = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c.contradictionId,
    resolution: 'provisional',
  });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(h.repo.getContradiction(c.contradictionId).state, 'resolved');
  assert.equal(h.repo.getRecord(c.oldRecordId).state, 'provisional');
  assert.equal(h.repo.getRecord(c.newRecordId).state, 'provisional');
});

test('a dismissed contradiction refuses followUp through resolve and openFollowUp and never mutates questions', (t) => {
  const h = makeHarness(t);
  const c = makeConflict(h);
  assert.equal(h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c.contradictionId,
    resolution: 'dismissed',
  }).ok, true);
  const questionCount = h.repo.findQuestions({}).length;
  const interestBefore = h.repo.getInterest(c.newQ.interest.id);
  const followUp = {
    herWords: '那么后来究竟发生了什么？',
    gap: { missing: '后来呢' },
    whyNow: '刚想到这个问题',
  };

  const viaOpen = h.contra.openFollowUp({
    opKey: uniqueOp('follow'),
    contradictionId: c.contradictionId,
    ...followUp,
  });
  assert.equal(viaOpen.ok, false);
  assert.equal(viaOpen.code, 'INVALID');

  const viaResolve = h.contra.resolve({
    opKey: uniqueOp('follow'),
    contradictionId: c.contradictionId,
    resolution: 'dismissed',
    followUp,
  });
  assert.equal(viaResolve.ok, false);
  assert.equal(viaResolve.code, 'INVALID');
  assert.equal(h.repo.findQuestions({}).length, questionCount);
  assert.equal(h.repo.getContradiction(c.contradictionId).followUpQuestionId, null);
  assert.equal(h.repo.getInterest(c.newQ.interest.id).state, interestBefore.state);
  assert.equal(h.repo.getInterest(c.newQ.interest.id).reopenedFrom, interestBefore.reopenedFrom);

  // Also the FIRST resolve(dismissed, followUp) must reject (and roll back).
  const c2 = makeConflict(h);
  const before2 = h.repo.findQuestions({}).length;
  const first = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c2.contradictionId,
    resolution: 'dismissed',
    followUp,
  });
  assert.equal(first.ok, false);
  assert.equal(first.code, 'INVALID');
  assert.equal(h.repo.findQuestions({}).length, before2);
  assert.equal(h.repo.getContradiction(c2.contradictionId).state, 'open');
  assert.equal(h.repo.getRecord(c2.oldRecordId).state, 'disputed');
});

test('expireDue without opKey runs a fresh sweep at the same now instead of replaying an old receipt', (t) => {
  const h = makeHarness(t);
  const first = makeRecord(h, { label: '先到期' });
  h.repo.updateRecord(first.recordId, { expiresAt: NOW });
  const one = h.contra.expireDue({ now: NOW });
  assert.equal(one.ok, true);
  assert.equal(one.replayed, false);
  assert.ok(one.expiredIds.includes(first.recordId));

  const second = makeRecord(h, { label: '后到期' });
  h.repo.updateRecord(second.recordId, { expiresAt: NOW });
  const two = h.contra.expireDue({ now: NOW });
  assert.equal(two.ok, true);
  assert.equal(two.replayed, false);
  assert.ok(two.expiredIds.includes(second.recordId));
  assert.equal(h.repo.getRecord(second.recordId).state, 'expired');
});

test('resolved replay with the same resolution is side-effect free: follow-ups are returned or deduped, never created; another resolution is rejected', (t) => {
  const h = makeHarness(t);
  const followUp = {
    herWords: '那么后来究竟发生了什么？',
    gap: { missing: '后来呢' },
    whyNow: '刚想到这个问题',
  };

  // (a) Resolved WITHOUT a follow-up: the same-resolution replay carrying a
  // followUp must be a clean no-op (deduped), never a hidden question creation.
  const c = makeConflict(h);
  const done = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c.contradictionId,
    resolution: 'provisional',
  });
  assert.equal(done.ok, true);
  assert.equal(done.followUpQuestionId, null);
  const questionsBefore = h.repo.findQuestions({}).length;
  const replayWithNewFollowUp = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c.contradictionId,
    resolution: 'provisional',
    followUp,
  });
  assert.equal(replayWithNewFollowUp.ok, true, JSON.stringify(replayWithNewFollowUp));
  assert.equal(replayWithNewFollowUp.unchanged, true);
  assert.equal(replayWithNewFollowUp.deduped, true);
  assert.equal(replayWithNewFollowUp.followUpQuestionId, null);
  assert.equal(h.repo.getContradiction(c.contradictionId).followUpQuestionId, null);
  assert.equal(h.repo.findQuestions({}).length, questionsBefore);
  assert.equal(h.repo.findAudits({ action: 'question_reopened' }).length, 0);
  const differentResolution = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c.contradictionId,
    resolution: 'superseded',
    followUp,
  });
  assert.equal(differentResolution.ok, false);
  assert.equal(differentResolution.code, 'INVALID');
  assert.equal(h.repo.findQuestions({}).length, questionsBefore);

  // (b) Resolved WITH a follow-up: a same-resolution replay returns the
  // ORIGINAL follow-up and creates nothing new (object or id form).
  const c2 = makeConflict(h);
  const initial = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c2.contradictionId,
    resolution: 'provisional',
    followUp,
  });
  assert.equal(initial.ok, true, JSON.stringify(initial));
  assert.ok(initial.followUpQuestionId);
  const originalFollowUpId = initial.followUpQuestionId;
  const questionsAfterInitial = h.repo.findQuestions({}).length;
  const replaySpec = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c2.contradictionId,
    resolution: 'provisional',
    followUp,
  });
  assert.equal(replaySpec.ok, true, JSON.stringify(replaySpec));
  assert.equal(replaySpec.unchanged, true);
  assert.equal(replaySpec.followUpQuestionId, originalFollowUpId);
  assert.equal(replaySpec.followUpQuestion.id, originalFollowUpId);
  assert.equal(h.repo.findQuestions({}).length, questionsAfterInitial);
  assert.equal(h.repo.findAudits({ action: 'question_reopened' }).length, 1);
  const replayById = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c2.contradictionId,
    resolution: 'provisional',
    followUpQuestionId: originalFollowUpId,
  });
  assert.equal(replayById.ok, true);
  assert.equal(replayById.unchanged, true);
  assert.equal(replayById.followUpQuestionId, originalFollowUpId);
  assert.equal(h.repo.findQuestions({}).length, questionsAfterInitial);
  const conflictingId = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c2.contradictionId,
    resolution: 'provisional',
    followUpQuestionId: 'a-different-question-id',
  });
  assert.equal(conflictingId.ok, false);
  assert.equal(conflictingId.code, 'INVALID');
  assert.equal(h.repo.findQuestions({}).length, questionsAfterInitial);
  const differentResolution2 = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c2.contradictionId,
    resolution: 'provisional',
    followUpQuestionId: originalFollowUpId,
  });
  assert.equal(differentResolution2.ok, true); // same resolution is still idempotent

  // (c) A still-open needs_more contradiction may add a follow-up later: that
  // IS a write, so it says unchanged:false; the next replay dedupes it.
  const c3 = makeConflict(h);
  assert.equal(h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c3.contradictionId,
    resolution: 'needs_more',
  }).ok, true);
  const questionsBeforeAdd = h.repo.findQuestions({}).length;
  const added = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c3.contradictionId,
    resolution: 'needs_more',
    followUp,
  });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal(added.unchanged, false);
  assert.ok(added.followUpQuestionId);
  assert.equal(h.repo.findQuestions({}).length, questionsBeforeAdd + 1);
  const repeatNeedsMore = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: c3.contradictionId,
    resolution: 'needs_more',
    followUp,
  });
  assert.equal(repeatNeedsMore.ok, true);
  assert.equal(repeatNeedsMore.unchanged, true);
  assert.equal(repeatNeedsMore.followUpQuestionId, added.followUpQuestionId);
  assert.equal(h.repo.findQuestions({}).length, questionsBeforeAdd + 1);
});

// ---------------------------------------------------------------------------
// review: resolution must re-evaluate the CURRENT evidence, not trust the
// opening audit's from=active / old confidence
// ---------------------------------------------------------------------------

test('retracted evidence during dispute: dismissed / superseded / retracted resolutions never restore active from the old audit', (t) => {
  const h = makeHarness(t);
  const lifecycle = createEvidenceLifecycleService({ repository: h.repo, now: () => h.clock.now });
  const cases = [
    ['dismissed', () => ({ resolution: 'dismissed' })],
    ['superseded', (c) => ({ resolution: 'superseded', winnerRecordId: c.oldRecordId })],
    ['retracted', (c) => ({ resolution: 'retracted', retractedRecordIds: [c.newRecordId] })],
  ];
  for (const [label, requestOf] of cases) {
    const c = makeStrongConflict(h);
    for (const evidenceId of c.oldEvidenceIds) {
      const out = lifecycle.retractEvidence(evidenceId, 'owner', `retract disputed evidence (${label})`);
      assert.equal(out.ok, true, JSON.stringify(out));
    }
    assert.equal(h.repo.getRecord(c.oldRecordId).state, 'disputed');
    assert.equal(h.repo.getRecord(c.oldRecordId).confidence, 0.3);

    const res = h.contra.resolve({
      opKey: uniqueOp('resolve-retracted-evidence'),
      contradictionId: c.contradictionId,
      ...requestOf(c),
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    const oldRow = h.repo.getRecord(c.oldRecordId);
    assert.equal(oldRow.state, 'provisional', `${label}: ineligible old record was restored active`);
    assert.equal(oldRow.confidence, 0.3);
    assert.notEqual(oldRow.state, 'active');
    const restoredAudits = h.repo.findAudits({
      action: CONTRADICTION_AUDIT.RECORD_RESTORED,
      objectId: c.oldRecordId,
    });
    assert.ok(restoredAudits.length >= 1);
    const last = restoredAudits[restoredAudits.length - 1];
    assert.match(last.note, /eligible=false/);
    assert.match(last.note, /prior=active/);
    assert.equal(
      h.repo.getContradiction(c.contradictionId).state,
      label === 'dismissed' ? 'dismissed' : 'resolved',
    );
  }
});

test('resolution restores active only when CURRENT evidence earns activeEligible (enough snapshot_verified evidence)', (t) => {
  const h = makeHarness(t);
  const cases = [
    ['dismissed', () => ({ resolution: 'dismissed' })],
    ['superseded', (c) => ({ resolution: 'superseded', winnerRecordId: c.oldRecordId })],
    ['retracted', (c) => ({ resolution: 'retracted', retractedRecordIds: [c.newRecordId] })],
  ];
  for (const [label, requestOf] of cases) {
    const c = makeStrongConflict(h);
    const res = h.contra.resolve({
      opKey: uniqueOp('resolve-eligible-evidence'),
      contradictionId: c.contradictionId,
      ...requestOf(c),
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    const oldRow = h.repo.getRecord(c.oldRecordId);
    assert.equal(oldRow.state, 'active', `${label}: eligible old record should restore active`);
    assert.equal(oldRow.confidence, 0.7);
    assert.equal(h.repo.getEvidence(c.oldEvidenceIds[0]).state, 'active');
    assert.equal(h.repo.getEvidence(c.oldEvidenceIds[1]).state, 'active');
  }
});

// ---------------------------------------------------------------------------
// supersede chain (standalone)
// ---------------------------------------------------------------------------

test('supersede keeps a bidirectional supersedes/supersededBy chain across three records and never deletes evidence', (t) => {
  const h = makeHarness(t);
  const a = makeRecord(h, { label: 'A' });
  const b = makeRecord(h, { label: 'B' });
  const c = makeRecord(h, { label: 'C' });
  const req1 = { opKey: uniqueOp('supersede'), recordId: a.recordId, supersededBy: b.recordId };
  const s1 = h.contra.supersede(req1);
  assert.equal(s1.ok, true, JSON.stringify(s1));
  let aRow = h.repo.getRecord(a.recordId);
  let bRow = h.repo.getRecord(b.recordId);
  assert.equal(aRow.state, 'superseded');
  assert.equal(aRow.supersededBy, b.recordId);
  assert.equal(bRow.supersedes, a.recordId);
  assert.equal(bRow.state, 'provisional');
  assert.equal(h.repo.findAudits({ action: 'record_superseded' }).length, 1);
  assert.equal(h.repo.findAudits({ action: 'record_supersedes_linked' }).length, 1);

  const s2 = h.contra.supersede({
    opKey: uniqueOp('supersede'),
    recordId: b.recordId,
    supersededBy: c.recordId,
  });
  assert.equal(s2.ok, true, JSON.stringify(s2));
  aRow = h.repo.getRecord(a.recordId);
  bRow = h.repo.getRecord(b.recordId);
  const cRow = h.repo.getRecord(c.recordId);
  assert.equal(aRow.supersededBy, b.recordId);
  assert.equal(bRow.state, 'superseded');
  assert.equal(bRow.supersededBy, c.recordId);
  assert.equal(bRow.supersedes, a.recordId);
  assert.equal(cRow.supersedes, b.recordId);
  assert.equal(cRow.state, 'provisional');

  // Follow the chain in both directions; nothing was physically removed.
  assert.equal(h.repo.getRecord(aRow.supersededBy).id, b.recordId);
  assert.equal(h.repo.getRecord(bRow.supersededBy).id, c.recordId);
  assert.equal(h.repo.getRecord(cRow.supersedes).id, b.recordId);
  assert.equal(h.repo.getRecord(bRow.supersedes).id, a.recordId);
  assert.equal(h.repo.findRecords({}).length, 3);
  assert.deepEqual(h.repo.listRecordEvidence(a.recordId), [a.evidenceId]);
  assert.deepEqual(h.repo.listRecordEvidence(b.recordId), [b.evidenceId]);
  assert.deepEqual(h.repo.listRecordEvidence(c.recordId), [c.evidenceId]);
  assert.equal(h.repo.getEvidence(a.evidenceId).state, 'active');
  assert.equal(aRow.gist, a.record.gist);

  const replay = h.contra.supersede(req1);
  assert.equal(replay.replayed, true);
  assert.equal(h.repo.findAudits({ action: 'record_superseded' }).length, 2);
  const repeat = h.contra.supersede({ ...req1, opKey: uniqueOp('supersede') });
  assert.equal(repeat.ok, true);
  assert.equal(repeat.unchanged, true);

  const alreadyOther = h.contra.supersede({
    opKey: uniqueOp('supersede'),
    recordId: a.recordId,
    supersededBy: c.recordId,
  });
  assert.equal(alreadyOther.ok, false);
  assert.equal(alreadyOther.code, 'INVALID');
  const self = h.contra.supersede({
    opKey: uniqueOp('supersede'),
    recordId: a.recordId,
    supersededBy: a.recordId,
  });
  assert.equal(self.ok, false);
  const missing = h.contra.supersede({
    opKey: uniqueOp('supersede'),
    recordId: a.recordId,
    supersededBy: 'missing-record',
  });
  assert.equal(missing.ok, false);
  assert.equal(h.repo.getRecord(a.recordId).state, 'superseded');
});

// ---------------------------------------------------------------------------
// standalone contradiction service open + enum sanity
// ---------------------------------------------------------------------------

test('contradictionService.open disputes all existing records, unions evidence, and can be dismissed back to pre-dispute states', (t) => {
  const h = makeHarness(t);
  const a = makeRecord(h, { label: '甲' });
  const b = makeRecord(h, { label: '乙' });
  h.repo.updateRecord(a.recordId, { state: 'active' });
  const res = h.contra.open({
    opKey: uniqueOp('open-contradiction'),
    recordIds: [a.recordId, b.recordId],
    questionId: b.questionId,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  const row = h.repo.getContradiction(res.contradictionId);
  assert.equal(row.state, 'open');
  assert.deepEqual(row.recordIds, [a.recordId, b.recordId]);
  assert.deepEqual(new Set(row.evidenceIds), new Set([a.evidenceId, b.evidenceId]));
  assert.equal(row.questionId, b.questionId);
  assert.equal(h.repo.getRecord(a.recordId).state, 'disputed');
  assert.equal(h.repo.getRecord(b.recordId).state, 'disputed');

  const dismissed = h.contra.resolve({
    opKey: uniqueOp('resolve'),
    contradictionId: res.contradictionId,
    resolution: 'dismissed',
  });
  assert.equal(dismissed.ok, true);
  // a was only manually active with one attested evidence: re-evaluation
  // clamps the restored state to provisional.
  assert.equal(h.repo.getRecord(a.recordId).state, 'provisional');
  assert.equal(h.repo.getRecord(b.recordId).state, 'provisional');
  assert.deepEqual(CONTRADICTION_RESOLUTIONS, [
    'superseded',
    'provisional',
    'retracted',
    'needs_more',
    'dismissed',
  ]);
});
