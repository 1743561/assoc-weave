import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Repository } from '../src/storage/repository.mjs';
import { POLICY_VERSION } from '../src/core/constants.mjs';
import { createWriteService } from '../src/services/write-service.mjs';
import { createRecallService } from '../src/services/recall-service.mjs';
import { createContradictionService } from '../src/services/contradiction-service.mjs';
import { createConsolidateService } from '../src/services/consolidate-service.mjs';
import { computeConfidence } from '../src/services/confidence.mjs';
import { createIndexer } from '../src/indexer/indexer.mjs';
import {
  createEvidenceLifecycleService,
  EVIDENCE_LIFECYCLE_AUDIT,
  EVIDENCE_LIFECYCLE_STATES,
} from '../src/services/evidence-lifecycle.mjs';

const NOW = '2026-12-27T04:00:00.000Z';
const LATER = '2026-12-27T05:00:00.000Z';
const LATER2 = '2026-12-27T06:00:00.000Z';
const LATER3 = '2026-12-27T07:00:00.000Z';
const OWNER_DESK = 'owner:desk';

let seq = 0;
let opSeq = 0;

function freshWords(label = '渡鸦') {
  seq += 1;
  return `${label}真的记得住人脸吗？第${seq}个问题：能记多久。`;
}

function nextOp(label) {
  opSeq += 1;
  return `m15-gap-evidence-${label}-${opSeq}`;
}

function makeHarness(t, options = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fm-evidence-lifecycle-'));
  const clock = { now: NOW };
  const repo = new Repository(path.join(dir, 'fish.sqlite'), { now: () => clock.now });
  const write = createWriteService({
    store: repo,
    now: () => clock.now,
    ...(options.allowActive === false ? {} : { allowActive: true }),
  });
  const lifecycle = createEvidenceLifecycleService({
    repository: repo,
    now: () => clock.now,
    ...(options.lifecycle ?? {}),
  });
  t.after(() => {
    try {
      repo.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, repo, write, lifecycle, clock };
}

function openQuestion(h, overrides = {}) {
  const herWords = overrides.herWords ?? freshWords();
  const res = h.write.openQuestion({
    opKey: nextOp('open'),
    channelId: OWNER_DESK,
    herWords,
    whyInteresting: `想弄明白：${herWords}`,
    gap: { known: ['渡鸦会认人'], missing: '能记多久', guesses: [] },
    whyNow: '这一轮她自己问起',
    ...overrides,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
}

/**
 * Insert one real fm_evidence row (and its FK-required inquiry) for a question.
 * `strong` = snapshot_verified with a hash + ref; otherwise attested_by_her.
 */
function addEvidence(h, questionId, options = {}) {
  seq += 1;
  const id = options.id ?? `ev_m15gap_${seq}`;
  const inquiryId = `inquiry_${id}`;
  h.repo.insertInquiry({
    id: inquiryId,
    questionId,
    trigger: 'manual',
    state: 'done',
    policyVersion: POLICY_VERSION,
    startedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  });
  const strong = options.strong !== false;
  h.repo.insertEvidence({
    id,
    questionId,
    inquiryId,
    kind: 'web',
    url: `https://evidence.example/${id}`,
    title: `来源 ${id}`,
    quote: `引文 ${id}：渡鸦能记住人脸。`,
    accessedAt: NOW,
    verification: strong ? 'snapshot_verified' : 'attested_by_her',
    snapshotHash: strong ? `snapshot-hash-${id}` : null,
    snapshotRef: strong ? `snapshot-ref-${id}` : null,
    sourceRef: options.sourceRef ?? null,
    credibility: strong ? 0.8 : 0.4,
    staleAt: options.staleAt ?? null,
    supersedes: options.supersedes ?? null,
    state: options.state ?? 'active',
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

function appraise(h, questionId, overrides = {}) {
  const res = h.write.appraiseAndCommit({
    opKey: nextOp('appraise'),
    questionId,
    herWords: '原来能记好几年，不过实验只有 12 只鸟',
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: '渡鸦能记住人脸，实验记录持续数年' },
    ...overrides,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
}

function tableNames(repo) {
  return repo
    .getRawConnection()
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
}

function auditCount(repo) {
  return repo.findAudits({}).length;
}

/** Two active .7 records (2 snapshot_verified each) in one open contradiction. */
function makeDisputedPair(h) {
  const qa = openQuestion(h);
  const a1 = addEvidence(h, qa.questionId);
  const a2 = addEvidence(h, qa.questionId);
  const a = appraise(h, qa.questionId);
  assert.equal(a.record.state, 'active');
  assert.equal(a.record.confidence, 0.7);
  const qb = openQuestion(h);
  const b1 = addEvidence(h, qb.questionId);
  const b2 = addEvidence(h, qb.questionId);
  const b = appraise(h, qb.questionId, {
    conflictsWith: [a.recordId],
    candidate: { kind: 'semantic', gist: '相反记录：渡鸦只能记住很短的时间' },
  });
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.ok(b.contradictionId, JSON.stringify(b));
  assert.equal(h.repo.getRecord(a.recordId).state, 'disputed');
  assert.equal(h.repo.getRecord(b.recordId).state, 'disputed');
  return {
    aRecordId: a.recordId,
    bRecordId: b.recordId,
    aEvidence: [a1, a2],
    bEvidence: [b1, b2],
    contradictionId: b.contradictionId,
  };
}

// ---------------------------------------------------------------------------
// 1. active -> provisional on retract + confidence recompute + audit + chain
// ---------------------------------------------------------------------------

test('evidence retract: active record is downgraded to provisional, confidence recomputed, audit has who/when/why, chain & touch untouched', (t) => {
  const h = makeHarness(t);
  const q = openQuestion(h);
  const e1 = addEvidence(h, q.questionId);
  const e2 = addEvidence(h, q.questionId);
  const created = appraise(h, q.questionId);
  const recordId = created.recordId;
  // A successor Evidence row (not linked to this record) keeps its supersedes
  // lineage even when its predecessor is retracted.
  const successor = addEvidence(h, q.questionId, { supersedes: e1 });
  assert.equal(created.record.state, 'active');
  assert.equal(created.record.confidence, 0.7);
  assert.deepEqual(new Set(h.repo.listRecordEvidence(recordId)), new Set([e1, e2]));
  assert.deepEqual(h.repo.listRecordsForEvidence(e1).map((r) => r.id), [recordId]);

  const beforeRecord = h.repo.getRecord(recordId);
  const beforeEvidence = h.repo.getEvidence(e1);
  const beforeOtherEvidence = h.repo.getEvidence(e2);
  const beforeAudits = auditCount(h.repo);
  const beforeTouches = h.repo.findTouches({}).length;
  const beforeTables = tableNames(h.repo);
  const beforeAppraisal = h.repo.getAppraisal(created.appraisalId);

  h.clock.now = LATER;
  const res = h.lifecycle.retractEvidence(e1, 'owner', '原网页已删除，撤回该来源');
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.changed, true);
  assert.equal(res.replayed, false);
  assert.equal(res.evidenceId, e1);
  assert.equal(res.actor, 'owner');
  assert.equal(res.state, 'retracted');
  assert.equal(res.previousState, 'active');
  assert.deepEqual(res.recordIds, [recordId]);
  assert.deepEqual(res.changedRecordIds, [recordId]);
  assert.equal(res.recordChanges.length, 1);
  assert.deepEqual(res.recordChanges[0], {
    recordId,
    previousState: 'active',
    state: 'provisional',
    previousConfidence: 0.7,
    confidence: 0.5,
    changed: true,
    recomputed: true,
  });
  assert.equal(res.auditIds.length, 2);
  assert.equal(res.evidence.state, 'retracted');
  assert.equal(res.records.length, 1);
  assert.equal(res.records[0].state, 'provisional');

  // Evidence row: only state/updatedAt move; the quote / verification / snapshot
  // proof / URL / accessedAt / timestamps stay exactly as stored (no delete).
  const afterEvidence = h.repo.getEvidence(e1);
  for (const field of [
    'id', 'questionId', 'inquiryId', 'kind', 'url', 'title', 'quote', 'accessedAt',
    'verification', 'snapshotHash', 'snapshotRef', 'sourceRef', 'credibility',
    'staleAt', 'supersedes', 'createdAt',
  ]) {
    assert.deepEqual(afterEvidence[field], beforeEvidence[field], `evidence.${field}`);
  }
  assert.equal(afterEvidence.state, 'retracted');
  assert.equal(afterEvidence.updatedAt, LATER);
  assert.equal(h.repo.getEvidence(successor).supersedes, e1);
  assert.equal(h.repo.getEvidence(successor).state, 'active');

  // The other evidence is untouched and the link rows still exist.
  assert.deepEqual(h.repo.getEvidence(e2), beforeOtherEvidence);
  assert.deepEqual(new Set(h.repo.listRecordEvidence(recordId)), new Set([e1, e2]));
  assert.equal(h.repo.listEvidenceForRecord(recordId).find((e) => e.id === e1).state, 'retracted');

  // Record: state + confidence recomputed from the current (remaining) evidence;
  // the last active-eligible snapshot source is now below the threshold.
  const afterRecord = h.repo.getRecord(recordId);
  assert.equal(afterRecord.state, 'provisional');
  assert.equal(afterRecord.confidence, 0.5);
  assert.equal(afterRecord.updatedAt, LATER);
  for (const field of [
    'id', 'kind', 'entry', 'domain', 'gist', 'herWords', 'importance',
    'storageStrength', 'retrievalStrength', 'validFrom', 'validTo', 'expiresAt',
    'anchorKind', 'anchorSourceRef', 'ownerConfirmed', 'reviewAt', 'pinned',
    'paused', 'sensitivity', 'fromQuestionId', 'curiosityState', 'lastTouchedAt',
    'touchCount', 'touchKinds', 'scope', 'policyVersion', 'createdAt',
  ]) {
    assert.deepEqual(afterRecord[field], beforeRecord[field], `record.${field}`);
  }
  assert.equal(h.repo.findTouches({}).length, beforeTouches);
  assert.equal(h.repo.findTouches({ recordId }).length, 0);
  assert.deepEqual(h.repo.getAppraisal(created.appraisalId), beforeAppraisal);

  // Re-running the SAME server-side confidence on the current evidence agrees.
  const recomputed = computeConfidence(h.repo.listEvidenceForRecord(recordId), {
    now: LATER,
    allowActive: true,
  });
  assert.equal(recomputed.confidence, 0.5);
  assert.equal(recomputed.activeEligible, false);
  assert.equal(recomputed.recommendedState, 'provisional');
  assert.ok(recomputed.reasons.includes('below_active_threshold'));

  // Audit: who / when / why for the evidence retract, plus the record recompute.
  const evidenceAudit = h.repo.findAudits({
    action: EVIDENCE_LIFECYCLE_AUDIT.EVIDENCE_RETRACTED,
    objectId: e1,
  });
  assert.equal(evidenceAudit.length, 1);
  const a = evidenceAudit[0];
  assert.equal(a.actor, 'owner');
  assert.equal(a.at, LATER);
  assert.equal(a.objectType, 'fm_evidence');
  assert.equal(a.policyVersion, POLICY_VERSION);
  assert.ok(a.note.includes('from=active;to=retracted'));
  assert.ok(a.note.includes('原网页已删除，撤回该来源'));
  assert.match(a.note, /reasonHash=[0-9a-f]{64}/);
  assert.ok(a.beforeHash && a.afterHash);
  assert.notEqual(a.beforeHash, a.afterHash);

  const recordAudits = h.repo.findAudits({
    action: EVIDENCE_LIFECYCLE_AUDIT.RECORD_CONFIDENCE_RECOMPUTED,
    objectId: recordId,
  });
  assert.equal(recordAudits.length, 1);
  assert.equal(recordAudits[0].actor, 'provider');
  assert.equal(recordAudits[0].at, LATER);
  assert.match(recordAudits[0].note, /from=active;to=provisional/);
  assert.ok(recordAudits[0].note.includes('confidence=0.7->0.5'));
  assert.ok(recordAudits[0].note.includes(`evidenceId=${e1}`));
  assert.ok(recordAudits[0].beforeHash && recordAudits[0].afterHash);
  assert.notEqual(recordAudits[0].beforeHash, recordAudits[0].afterHash);
  assert.equal(auditCount(h.repo), beforeAudits + 2);

  // No belief, no new table, no touch fields.
  const afterTables = tableNames(h.repo);
  assert.deepEqual(afterTables, beforeTables);
  assert.equal(afterTables.some((name) => /belief/i.test(name)), false);
});

// ---------------------------------------------------------------------------
// 2. all evidence withdrawn -> no usable evidence; later writes cannot cite it
// ---------------------------------------------------------------------------

test('evidence retract: no usable evidence leaves confidence 0.3, no active eligibility, and a later appraise cannot cite the retracted row', (t) => {
  const h = makeHarness(t);
  const q = openQuestion(h);
  const e1 = addEvidence(h, q.questionId, { strong: false });
  const first = appraise(h, q.questionId);
  assert.equal(first.record.state, 'provisional');
  assert.equal(first.record.confidence, 0.5);
  assert.deepEqual(h.repo.listRecordEvidence(first.recordId), [e1]);

  // An attested-only row may count for the number but is never active-eligible.
  const before = computeConfidence(h.repo.listEvidenceForRecord(first.recordId), {
    now: NOW,
    allowActive: true,
  });
  assert.equal(before.confidence, 0.5);
  assert.equal(before.activeEligible, false);
  assert.equal(before.recommendedState, 'provisional');

  h.clock.now = LATER;
  const res = h.lifecycle.retractEvidence(e1, 'her', '自述来源记错了');
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.state, 'retracted');
  assert.equal(res.recordChanges[0].previousConfidence, 0.5);
  assert.equal(res.recordChanges[0].confidence, 0.3);
  assert.equal(res.recordChanges[0].previousState, 'provisional');
  assert.equal(res.recordChanges[0].state, 'provisional');

  const after = h.repo.getRecord(first.recordId);
  assert.equal(after.confidence, 0.3);
  assert.equal(after.state, 'provisional');
  const recomputed = computeConfidence(h.repo.listEvidenceForRecord(first.recordId), {
    now: LATER,
    allowActive: true,
  });
  assert.equal(recomputed.confidence, 0.3);
  assert.equal(recomputed.activeEligible, false);
  assert.equal(recomputed.counts.counted, 0);
  assert.equal(recomputed.counts.invalid, 1);
  assert.ok(recomputed.reasons.includes('no_usable_evidence'));

  // Retracted evidence is never usable even if someone hands it back to the
  // pure confidence function with every permissive option turned on.
  const retractedRow = h.repo.getEvidence(e1);
  const direct = computeConfidence([retractedRow], {
    now: LATER,
    allowActive: true,
    activeThreshold: 0,
  });
  assert.equal(direct.confidence, 0.3);
  assert.equal(direct.activeEligible, false);
  assert.equal(direct.counts.counted, 0);

  // A later write (same still-open question) uses only active evidence; the
  // retracted row contributes nothing and is not re-linked.
  const second = appraise(h, q.questionId, {
    candidate: { kind: 'semantic', gist: '渡鸦只能记住很短的时间' },
  });
  assert.equal(second.record.confidence, 0.3);
  assert.equal(second.record.state, 'provisional');
  assert.deepEqual(h.repo.listRecordEvidence(second.recordId), []);

  // Every evidence state is one of the schema's three.
  for (const row of h.repo.findEvidence({})) {
    assert.ok(EVIDENCE_LIFECYCLE_STATES.includes(row.state));
  }
});

// ---------------------------------------------------------------------------
// 3. every record citing the evidence; unrelated records / enough evidence
// ---------------------------------------------------------------------------

test('evidence retract: all citing records are recomputed, unrelated records are untouched, and a still-eligible record stays active', (t) => {
  const h = makeHarness(t);
  const q = openQuestion(h);
  const e1 = addEvidence(h, q.questionId);
  const e2 = addEvidence(h, q.questionId);
  const first = appraise(h, q.questionId);
  const second = appraise(h, q.questionId, {
    candidate: { kind: 'semantic', gist: '渡鸦能记住人脸，而且能记好几年' },
  });
  assert.notEqual(first.recordId, second.recordId);
  assert.deepEqual(
    new Set(h.repo.listRecordEvidence(first.recordId)),
    new Set([e1, e2]),
  );
  assert.deepEqual(
    new Set(h.repo.listRecordEvidence(second.recordId)),
    new Set([e1, e2]),
  );
  assert.equal(h.repo.getRecord(first.recordId).state, 'active');
  assert.equal(h.repo.getRecord(second.recordId).state, 'active');

  // Independent question with three strong sources: one retract still leaves
  // two (0.7 >= threshold) so this record MUST remain active.
  const q3 = openQuestion(h);
  const s1 = addEvidence(h, q3.questionId);
  addEvidence(h, q3.questionId);
  addEvidence(h, q3.questionId);
  const still = appraise(h, q3.questionId);
  assert.equal(still.record.state, 'active');
  assert.equal(still.record.confidence, 0.7);

  h.clock.now = LATER;
  const res = h.lifecycle.retractEvidence(e1, 'owner', '证据来源被撤回');
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.recordIds.length, 2);
  assert.equal(res.changedRecordIds.length, 2);
  assert.equal(res.recordChanges.filter((c) => c.changed).length, 2);
  for (const change of res.recordChanges) {
    assert.equal(change.previousState, 'active');
    assert.equal(change.state, 'provisional');
    assert.equal(change.previousConfidence, 0.7);
    assert.equal(change.confidence, 0.5);
  }
  assert.equal(h.repo.getRecord(first.recordId).state, 'provisional');
  assert.equal(h.repo.getRecord(first.recordId).confidence, 0.5);
  assert.equal(h.repo.getRecord(second.recordId).state, 'provisional');
  assert.equal(h.repo.getRecord(second.recordId).confidence, 0.5);
  assert.equal(
    h.repo.findAudits({
      action: EVIDENCE_LIFECYCLE_AUDIT.RECORD_CONFIDENCE_RECOMPUTED,
    }).length,
    2,
  );

  // Three strong evidence -> retract one -> still two strong -> stays active.
  const stillRes = h.lifecycle.retractEvidence(s1, 'owner', '只撤回三条中的一条');
  assert.equal(stillRes.ok, true, JSON.stringify(stillRes));
  assert.deepEqual(stillRes.recordIds, [still.recordId]);
  assert.equal(stillRes.recordChanges[0].changed, false);
  assert.equal(stillRes.recordChanges[0].state, 'active');
  assert.equal(stillRes.recordChanges[0].confidence, 0.7);
  assert.equal(stillRes.changedRecordIds.length, 0);
  assert.equal(h.repo.getRecord(still.recordId).state, 'active');
  assert.equal(h.repo.getRecord(still.recordId).confidence, 0.7);
  assert.equal(
    h.repo.findAudits({
      action: EVIDENCE_LIFECYCLE_AUDIT.RECORD_CONFIDENCE_RECOMPUTED,
      objectId: still.recordId,
    }).length,
    0,
  );
});

// ---------------------------------------------------------------------------
// 4. idempotency: repeated retract, opKey replay, opKey conflict
// ---------------------------------------------------------------------------

test('evidence retract: repeated retract is a no-op, opKey replay has one effect, same opKey with another payload is STALE', (t) => {
  const h = makeHarness(t);
  const q = openQuestion(h);
  const e1 = addEvidence(h, q.questionId);
  addEvidence(h, q.questionId);
  const created = appraise(h, q.questionId);

  h.clock.now = LATER;
  const first = h.lifecycle.retractEvidence(e1, 'owner', '第一次撤回');
  assert.equal(first.ok, true);
  assert.equal(first.changed, true);
  assert.equal(first.replayed, false);
  const auditsAfterFirst = auditCount(h.repo);
  const rowAfterFirst = h.repo.getRecord(created.recordId);
  const evidenceAfterFirst = h.repo.getEvidence(e1);

  h.clock.now = LATER2;
  const repeat = h.lifecycle.retractEvidence(e1, 'owner', '换了个说法再撤回一次');
  assert.equal(repeat.ok, true, JSON.stringify(repeat));
  assert.equal(repeat.changed, false);
  assert.equal(repeat.previousState, 'retracted');
  assert.equal(repeat.state, 'retracted');
  assert.deepEqual(repeat.recordIds, []);
  assert.deepEqual(repeat.auditIds, []);
  assert.equal(auditCount(h.repo), auditsAfterFirst);
  assert.deepEqual(h.repo.getRecord(created.recordId), rowAfterFirst);
  assert.deepEqual(h.repo.getEvidence(e1), evidenceAfterFirst);

  // Explicit opKey: retract -> restore -> retract, then replay the retract.
  const restore = h.lifecycle.restoreEvidence(e1, 'owner', '复核：快照仍可验证');
  assert.equal(restore.ok, true, JSON.stringify(restore));
  assert.equal(h.repo.getRecord(created.recordId).state, 'active');
  assert.equal(h.repo.getEvidence(e1).state, 'active');

  h.clock.now = LATER3;
  const request = {
    opKey: 'm15gap-evidence-claim-op-1',
    evidenceId: e1,
    actor: 'owner',
    reason: '带 opKey 的正式撤回',
  };
  const withKey = h.lifecycle.retractEvidence(request);
  assert.equal(withKey.ok, true, JSON.stringify(withKey));
  assert.equal(withKey.replayed, false);
  const auditsAfterKey = auditCount(h.repo);
  const recordAfterKey = h.repo.getRecord(created.recordId);
  assert.equal(recordAfterKey.state, 'provisional');
  assert.equal(recordAfterKey.confidence, 0.5);

  h.clock.now = LATER3;
  const replay = h.lifecycle.retractEvidence({ ...request });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.changed, true);
  assert.equal(replay.evidenceId, e1);
  assert.equal(replay.state, 'retracted');
  assert.equal(auditCount(h.repo), auditsAfterKey);
  assert.deepEqual(h.repo.getRecord(created.recordId), recordAfterKey);
  assert.equal(h.repo.getIdempotency(request.opKey).method, 'evidence_retract');

  const conflict = h.lifecycle.retractEvidence({
    ...request,
    reason: '同一 opKey 换了原因（应当 STALE）',
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'STALE');
  assert.equal(conflict.replayed, false);
  assert.equal(auditCount(h.repo), auditsAfterKey);
  assert.equal(h.repo.getEvidence(e1).state, 'retracted');
});

// ---------------------------------------------------------------------------
// 5. restore / re-review; repeated restore no-op
// ---------------------------------------------------------------------------

test('evidence restore: re-review returns an eligible snapshot_verified record to active; repeated restore is a no-op with no extra audit', (t) => {
  const h = makeHarness(t);
  const q = openQuestion(h);
  const e1 = addEvidence(h, q.questionId);
  addEvidence(h, q.questionId);
  const created = appraise(h, q.questionId);

  h.clock.now = LATER;
  assert.equal(h.lifecycle.retractEvidence(e1, 'owner', '先撤回').ok, true);
  assert.equal(h.repo.getRecord(created.recordId).state, 'provisional');
  assert.equal(h.repo.getRecord(created.recordId).confidence, 0.5);

  h.clock.now = LATER2;
  const restored = h.lifecycle.restoreEvidence(e1, 'owner', '复核通过：快照哈希重新对上');
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(restored.changed, true);
  assert.equal(restored.previousState, 'retracted');
  assert.equal(restored.state, 'active');
  assert.equal(restored.evidence.state, 'active');
  assert.equal(restored.evidence.updatedAt, LATER2);
  assert.equal(h.repo.getRecord(created.recordId).state, 'active');
  assert.equal(h.repo.getRecord(created.recordId).confidence, 0.7);
  assert.deepEqual(restored.recordIds, [created.recordId]);
  assert.equal(restored.recordChanges[0].previousState, 'provisional');
  assert.equal(restored.recordChanges[0].state, 'active');
  assert.equal(restored.recordChanges[0].previousConfidence, 0.5);
  assert.equal(restored.recordChanges[0].confidence, 0.7);

  const restoreAudit = h.repo.findAudits({
    action: EVIDENCE_LIFECYCLE_AUDIT.EVIDENCE_RESTORED,
    objectId: e1,
  });
  assert.equal(restoreAudit.length, 1);
  assert.equal(restoreAudit[0].actor, 'owner');
  assert.equal(restoreAudit[0].at, LATER2);
  assert.ok(restoreAudit[0].note.includes('from=retracted;to=active'));
  assert.ok(restoreAudit[0].note.includes('复核通过：快照哈希重新对上'));
  const auditsAfterRestore = auditCount(h.repo);

  // Retracted/stale evidence retains its quote; restore does not change it.
  assert.equal(h.repo.getEvidence(e1).quote, `引文 ${e1}：渡鸦能记住人脸。`);

  h.clock.now = LATER3;
  const again = h.lifecycle.restoreEvidence(e1, 'owner', '再点一次恢复');
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.changed, false);
  assert.equal(again.state, 'active');
  assert.deepEqual(again.recordIds, []);
  assert.deepEqual(again.auditIds, []);
  assert.equal(auditCount(h.repo), auditsAfterRestore);
  assert.equal(h.repo.getEvidence(e1).updatedAt, LATER2);
});

// ---------------------------------------------------------------------------
// 6. attested self-report can never become active via restore
// ---------------------------------------------------------------------------

test('evidence restore: attested_by_her evidence never promotes a record to active, even with allowActive=true and a review', (t) => {
  const h = makeHarness(t);
  const q = openQuestion(h);
  const e1 = addEvidence(h, q.questionId, { strong: false });
  const e2 = addEvidence(h, q.questionId, { strong: false });
  const created = appraise(h, q.questionId);
  // Two weak/attested rows raise the number (0.7) but never eligibility.
  assert.equal(created.record.confidence, 0.7);
  assert.equal(created.record.state, 'provisional');
  const before = computeConfidence(h.repo.listEvidenceForRecord(created.recordId), {
    now: NOW,
    allowActive: true,
  });
  assert.equal(before.activeEligible, false);
  assert.equal(before.counts.snapshotVerified, 0);
  assert.equal(before.recommendedState, 'provisional');

  h.clock.now = LATER;
  assert.equal(h.lifecycle.retractEvidence(e1, 'her', '自述来源要先核对').ok, true);
  assert.equal(h.repo.getRecord(created.recordId).confidence, 0.5);
  h.clock.now = LATER2;
  const restored = h.lifecycle.restoreEvidence(e1, 'her', '复核后只有自述，没有快照');
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(restored.evidence.state, 'active');
  assert.equal(h.repo.getRecord(created.recordId).state, 'provisional');
  assert.equal(h.repo.getRecord(created.recordId).confidence, 0.7);
  const after = computeConfidence(h.repo.listEvidenceForRecord(created.recordId), {
    now: LATER2,
    allowActive: true,
    activeThreshold: 0,
  });
  assert.equal(after.activeEligible, false);
  assert.equal(after.recommendedState, 'provisional');
  assert.ok(after.reasons.includes('active_requires_snapshot_verified'));

  // The record audit must never claim a provisional -> active promotion here.
  const recomputed = h.repo.findAudits({
    action: EVIDENCE_LIFECYCLE_AUDIT.RECORD_CONFIDENCE_RECOMPUTED,
    objectId: created.recordId,
  });
  assert.equal(recomputed.some((row) => /to=active(?:;|$)/.test(row.note)), false);
  assert.equal(h.repo.findRecords({ state: 'active' }).length, 0);
});

// ---------------------------------------------------------------------------
// 7. stale state and legal transitions
// ---------------------------------------------------------------------------

test('evidence stale state: active -> stale -> active and stale -> retracted are legal; illegal transitions are INVALID; repeats are no-ops', (t) => {
  const h = makeHarness(t);
  const q = openQuestion(h);
  const e1 = addEvidence(h, q.questionId);
  addEvidence(h, q.questionId);
  const created = appraise(h, q.questionId);

  h.clock.now = LATER;
  const stale = h.lifecycle.markEvidenceStale(e1, 'her', '资料过旧，待复核');
  assert.equal(stale.ok, true, JSON.stringify(stale));
  assert.equal(stale.changed, true);
  assert.equal(stale.previousState, 'active');
  assert.equal(stale.state, 'stale');
  assert.equal(h.repo.getEvidence(e1).state, 'stale');
  assert.equal(h.repo.getRecord(created.recordId).state, 'provisional');
  assert.equal(h.repo.getRecord(created.recordId).confidence, 0.5);
  const staleAudit = h.repo.findAudits({
    action: EVIDENCE_LIFECYCLE_AUDIT.EVIDENCE_MARKED_STALE,
    objectId: e1,
  });
  assert.equal(staleAudit.length, 1);
  assert.equal(staleAudit[0].actor, 'her');
  assert.ok(staleAudit[0].note.includes('from=active;to=stale'));
  assert.ok(staleAudit[0].note.includes('资料过旧，待复核'));

  const auditsAfterStale = auditCount(h.repo);
  const staleRepeat = h.lifecycle.markEvidenceStale(e1, 'her', '再说一次');
  assert.equal(staleRepeat.ok, true);
  assert.equal(staleRepeat.changed, false);
  assert.equal(auditCount(h.repo), auditsAfterStale);

  // stale -> active via explicit re-review.
  const fromStale = h.lifecycle.restoreEvidence(e1, 'owner', '复核通过');
  assert.equal(fromStale.ok, true, JSON.stringify(fromStale));
  assert.equal(fromStale.previousState, 'stale');
  assert.equal(fromStale.state, 'active');
  assert.equal(h.repo.getRecord(created.recordId).state, 'active');
  assert.equal(h.repo.getRecord(created.recordId).confidence, 0.7);

  // active -> stale -> retracted (stale is a legal source for retract).
  h.clock.now = LATER2;
  assert.equal(h.lifecycle.markEvidenceStale(e1, 'her', '过旧').state, 'stale');
  const fromStaleToRetracted = h.lifecycle.retractEvidence(e1, 'owner', '过旧且已撤');
  assert.equal(fromStaleToRetracted.ok, true, JSON.stringify(fromStaleToRetracted));
  assert.equal(fromStaleToRetracted.previousState, 'stale');
  assert.equal(fromStaleToRetracted.state, 'retracted');
  assert.equal(h.repo.getRecord(created.recordId).state, 'provisional');

  // retracted -> stale is not a legal transition (must go through restore).
  const beforeIllegal = auditCount(h.repo);
  const illegal = h.lifecycle.markEvidenceStale(e1, 'owner', '试图从撤回直接变旧');
  assert.equal(illegal.ok, false);
  assert.equal(illegal.code, 'INVALID');
  assert.equal(h.repo.getEvidence(e1).state, 'retracted');
  assert.equal(auditCount(h.repo), beforeIllegal);
  assert.equal(h.repo.getRecord(created.recordId).state, 'provisional');

  // retracted -> active is a legal restore; active restore itself is a no-op.
  assert.equal(h.lifecycle.restoreEvidence(e1, 'owner', '再复核通过').state, 'active');
  const activeRestore = h.lifecycle.restoreEvidence(e1, 'owner', '已经 active 了');
  assert.equal(activeRestore.ok, true);
  assert.equal(activeRestore.changed, false);
  assert.equal(h.repo.getEvidence(e1).state, 'active');
});

// ---------------------------------------------------------------------------
// 8. bad ids, denied actors/channels/authorize, blank reason; no write on fail
// ---------------------------------------------------------------------------

test('evidence lifecycle failures: bad id, provider/stranger actor, non-owner channel, denied authorize and blank reason write nothing; a failed opKey stays retryable', (t) => {
  const h = makeHarness(t);
  const q = openQuestion(h);
  const e1 = addEvidence(h, q.questionId);
  addEvidence(h, q.questionId);
  const created = appraise(h, q.questionId);
  const beforeAudits = auditCount(h.repo);
  const beforeEvidence = h.repo.getEvidence(e1);
  const beforeRecord = h.repo.getRecord(created.recordId);
  const beforeIdem = h.repo.getRawConnection()
    .prepare('SELECT COUNT(*) AS c FROM fm_idempotency')
    .get().c;

  const missing = h.lifecycle.retractEvidence('ev_does_not_exist', 'owner', '坏 id');
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'INVALID');

  const noEvidenceId = h.lifecycle.retractEvidence('', 'owner', '空 id');
  assert.equal(noEvidenceId.ok, false);
  assert.equal(noEvidenceId.code, 'INVALID');

  const provider = h.lifecycle.retractEvidence(e1, 'provider', 'provider 不能撤回');
  assert.equal(provider.ok, false);
  assert.equal(provider.code, 'NOT_OWNER');

  const stranger = h.lifecycle.retractEvidence(e1, 'stranger', '陌生人');
  assert.equal(stranger.ok, false);
  assert.equal(stranger.code, 'NOT_OWNER');

  const noActor = h.lifecycle.retractEvidence({ evidenceId: e1, reason: '缺 actor' });
  assert.equal(noActor.ok, false);
  assert.equal(noActor.code, 'INVALID');

  const noReason = h.lifecycle.retractEvidence(e1, 'owner', '   ');
  assert.equal(noReason.ok, false);
  assert.equal(noReason.code, 'INVALID');

  const badChannel = h.lifecycle.retractEvidence(e1, 'owner', '外群不能撤证据', {
    channelId: 'group:public',
  });
  assert.equal(badChannel.ok, false);
  assert.equal(badChannel.code, 'NOT_OWNER');

  const badOpKey = h.lifecycle.retractEvidence({ evidenceId: e1, actor: 'owner', reason: 'x', opKey: '' });
  assert.equal(badOpKey.ok, false);
  assert.equal(badOpKey.code, 'INVALID');

  const badReview = h.lifecycle.restoreEvidence({ evidenceId: e1, actor: 'owner', reason: 'x', reviewed: 'yes' });
  assert.equal(badReview.ok, false);
  assert.equal(badReview.code, 'INVALID');

  // Nothing was written by any of those failures.
  assert.deepEqual(h.repo.getEvidence(e1), beforeEvidence);
  assert.deepEqual(h.repo.getRecord(created.recordId), beforeRecord);
  assert.equal(auditCount(h.repo), beforeAudits);
  assert.equal(
    h.repo.getRawConnection().prepare('SELECT COUNT(*) AS c FROM fm_idempotency').get().c,
    beforeIdem,
  );

  // An injected authorize seam denies without touching the store.
  const denied = createEvidenceLifecycleService({
    repository: h.repo,
    now: () => h.clock.now,
    authorize: () => ({ allowed: false, reason: 'test-denied' }),
  });
  beforeAudits; // keep the value visible: assert the denied call adds none.
  const deniedRes = denied.retractEvidence(e1, 'owner', '授权被拒');
  assert.equal(deniedRes.ok, false);
  assert.equal(deniedRes.code, 'NOT_OWNER');
  assert.deepEqual(h.repo.getEvidence(e1), beforeEvidence);
  assert.equal(auditCount(h.repo), beforeAudits);

  // A failed opKey transaction rolls back its placeholder, so the same key is
  // retryable with the now-valid payload.
  const opKey = 'm15gap-evidence-failed-then-retry';
  const failed = h.lifecycle.retractEvidence({
    opKey,
    evidenceId: 'ev_missing_for_opkey',
    actor: 'owner',
    reason: '第一次是坏 id',
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'INVALID');
  assert.equal(h.repo.getIdempotency(opKey), null);
  assert.equal(
    h.repo.getRawConnection().prepare('SELECT COUNT(*) AS c FROM fm_idempotency').get().c,
    beforeIdem,
  );

  const retry = h.lifecycle.retractEvidence({
    opKey,
    evidenceId: e1,
    actor: 'owner',
    reason: '修好 id 后重试同一 opKey',
  });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(retry.replayed, false);
  assert.equal(h.repo.getEvidence(e1).state, 'retracted');
  assert.equal(h.repo.getRecord(created.recordId).state, 'provisional');
});

// ---------------------------------------------------------------------------
// 9. recall reflects the recomputed state / confidence (no active hit, no touch)
// ---------------------------------------------------------------------------

test('evidence retract: recall in all three modes (real linked evidence + indexer) reads the downgraded provisional record and recomputed confidence; no touch', (t) => {
  const h = makeHarness(t);
  const q = openQuestion(h);
  const e1 = addEvidence(h, q.questionId);
  const e2 = addEvidence(h, q.questionId);
  const created = appraise(h, q.questionId);
  const indexer = createIndexer({ repository: h.repo, now: () => h.clock.now });
  assert.equal(indexer.rebuild().ok, true);
  assert.equal(indexer.getStatus().pending, 0);
  const recall = createRecallService({ store: h.repo, now: () => h.clock.now, indexer });
  const recallRequest = {
    sessionId: 'desk-voice-1',
    context: { channelId: OWNER_DESK },
    query: '渡鸦',
    topK: 5,
  };
  const before = recall.recall(recallRequest);
  assert.equal(before.ok, true);
  const beforeHit = before.hits.find((hit) => hit.record.id === created.recordId);
  assert.ok(beforeHit);
  assert.equal(beforeHit.record.state, 'active');
  assert.equal(beforeHit.record.confidence, 0.7);
  assert.match(before.candidateSource, /indexer/);

  const touchesBefore = h.repo.findTouches({}).length;
  h.clock.now = LATER;
  const retracted = h.lifecycle.retractEvidence(e1, 'owner', '来源撤回，召回不再以 active 返回');
  assert.equal(retracted.ok, true);

  // Every mode returns the same linked evidence and the same recomputed facts;
  // only ordering / affinity may differ. This also closes the gate note that
  // the original three-mode fixture never attached actual linked evidence.
  const observed = [];
  for (const mode of ['companion', 'task', 'mixed']) {
    const after = recall.recall({ ...recallRequest, mode });
    assert.equal(after.ok, true);
    assert.equal(after.mode, mode);
    // The FTS index still resolves the record id; recall re-hydrates the current
    // canonical row (provisional / 0.5) rather than reusing an old confidence.
    assert.match(after.candidateSource, /indexer/);
    const hit = after.hits.find((entry) => entry.record.id === created.recordId);
    assert.ok(hit, `hit in ${mode}`);
    assert.equal(hit.record.state, 'provisional');
    assert.equal(hit.record.confidence, 0.5);
    const file = after.files.find((entry) => entry.recordId === created.recordId);
    assert.ok(file);
    assert.equal(file.state, 'provisional');
    assert.equal(file.confidence, 0.5);
    assert.ok(file.uncertainty.includes('confidence 0.5'));
    assert.equal(
      after.files.some((entry) => entry.recordId === created.recordId && entry.state === 'active'),
      false,
    );
    assert.deepEqual([...h.repo.listRecordEvidence(created.recordId)].sort(), [e1, e2].sort());
    assert.deepEqual(h.repo.getEvidence(e1), retracted.evidence);
    observed.push(hit.record);
  }
  assert.deepEqual(observed[0], observed[1]);
  assert.deepEqual(observed[1], observed[2]);
  assert.equal(indexer.catchUp().ok, true);
  assert.equal(indexer.getStatus().pending, 0);

  // recall is read-only: neither retract nor recall touched the record.
  assert.equal(h.repo.findTouches({}).length, touchesBefore);
  assert.equal(h.repo.getRecord(created.recordId).touchCount, 0);
  assert.equal(h.repo.getRecord(created.recordId).curiosityState, 'fresh');
  assert.equal(h.repo.getRecord(created.recordId).lastTouchedAt, NOW);
});

// ---------------------------------------------------------------------------
// 10. disputed records are recomputed too (state stays disputed); expired stay
// ---------------------------------------------------------------------------

test('evidence retract: a disputed record is recomputed to confidence 0.3 and stays disputed (only resolution may leave); expired is untouched', (t) => {
  const h = makeHarness(t);
  const q = openQuestion(h);
  const e1 = addEvidence(h, q.questionId);
  const e2 = addEvidence(h, q.questionId);
  const created = appraise(h, q.questionId);
  assert.equal(created.record.state, 'active');

  // Simulate the state a Contradiction puts both sides in. Retract must not
  // skip the record, yet must not steal the disputed -> provisional transition
  // from Contradiction resolution (resolve requires every side disputed).
  h.repo.updateRecord(created.recordId, { state: 'disputed' });
  const disputedBefore = h.repo.getRecord(created.recordId);
  const auditsBefore = auditCount(h.repo);
  h.clock.now = LATER;
  const first = h.lifecycle.retractEvidence(e1, 'owner', '撤回 disputed 记录引用的证据 1');
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(first.recordIds, [created.recordId]);
  assert.equal(first.recordChanges[0].previousState, 'disputed');
  assert.equal(first.recordChanges[0].state, 'disputed');
  assert.equal(first.recordChanges[0].changed, true);
  assert.equal(first.recordChanges[0].recomputed, true);
  assert.equal(first.recordChanges[0].previousConfidence, 0.7);
  assert.equal(first.recordChanges[0].confidence, 0.5);
  assert.equal(h.repo.getRecord(created.recordId).state, 'disputed');
  assert.equal(h.repo.getRecord(created.recordId).confidence, 0.5);
  assert.equal(h.repo.getRecord(created.recordId).updatedAt, LATER);
  assert.equal(auditCount(h.repo), auditsBefore + 2);

  const second = h.lifecycle.retractEvidence(e2, 'owner', '撤回 disputed 记录引用的证据 2');
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.recordChanges[0].confidence, 0.3);
  assert.equal(h.repo.getRecord(created.recordId).state, 'disputed');
  assert.equal(h.repo.getRecord(created.recordId).confidence, 0.3);
  const recomputed = h.repo.findAudits({
    action: EVIDENCE_LIFECYCLE_AUDIT.RECORD_CONFIDENCE_RECOMPUTED,
    objectId: created.recordId,
  });
  assert.equal(recomputed.length, 2);
  assert.match(recomputed[1].note, /from=disputed;to=disputed/);
  assert.ok(recomputed[1].note.includes('confidence=0.5->0.3'));
  assert.ok(recomputed[1].note.includes('eligible=false'));
  const eligibility = computeConfidence(h.repo.listEvidenceForRecord(created.recordId), {
    now: LATER,
    allowActive: true,
  });
  assert.equal(eligibility.activeEligible, false);
  assert.equal(eligibility.confidence, 0.3);

  // An expired record is likewise not resurrected or recomputed by a retract.
  const q2 = openQuestion(h);
  const e3 = addEvidence(h, q2.questionId);
  addEvidence(h, q2.questionId);
  const expired = appraise(h, q2.questionId);
  h.repo.updateRecord(expired.recordId, { state: 'expired' });
  const expiredBefore = h.repo.getRecord(expired.recordId);
  const res2 = h.lifecycle.retractEvidence(e3, 'owner', '撤回 expired 记录的证据');
  assert.equal(res2.ok, true, JSON.stringify(res2));
  assert.equal(res2.recordChanges[0].recomputed, false);
  assert.equal(res2.recordChanges[0].changed, false);
  assert.equal(h.repo.getRecord(expired.recordId).state, 'expired');
  assert.deepEqual(h.repo.getRecord(expired.recordId), expiredBefore);
});

// ---------------------------------------------------------------------------
// 11. B1: contradiction.resolve must not restore active from the old audit
// ---------------------------------------------------------------------------

test('B1 regression — contradiction.resolve (dismissed / superseded / retracted) after retracting the evidence only restores provisional, never active', (t) => {
  // dismissed: both sides were active; only A's two evidence rows are retracted.
  {
    const h = makeHarness(t);
    const contradiction = createContradictionService({ repository: h.repo, now: () => h.clock.now });
    const p = makeDisputedPair(h);
    h.clock.now = LATER;
    assert.equal(h.lifecycle.retractEvidence(p.aEvidence[0], 'owner', '撤回 A 证据 1').ok, true);
    assert.equal(h.lifecycle.retractEvidence(p.aEvidence[1], 'owner', '撤回 A 证据 2').ok, true);
    assert.equal(h.repo.getRecord(p.aRecordId).state, 'disputed');
    assert.equal(h.repo.getRecord(p.aRecordId).confidence, 0.3);

    const resolved = contradiction.resolve({
      opKey: nextOp('resolve-dismissed'),
      contradictionId: p.contradictionId,
      resolution: 'dismissed',
    });
    assert.equal(resolved.ok, true, JSON.stringify(resolved));
    const a = h.repo.getRecord(p.aRecordId);
    assert.equal(a.state, 'provisional', 'retracted evidence must not be restored to active');
    assert.equal(a.confidence, 0.3);
    assert.equal(h.repo.getRecord(p.bRecordId).state, 'active');
    assert.equal(h.repo.getRecord(p.bRecordId).confidence, 0.7);
    assert.equal(h.repo.getContradiction(p.contradictionId).state, 'dismissed');
    assert.equal(computeConfidence(h.repo.listEvidenceForRecord(p.aRecordId), {
      now: LATER,
      allowActive: true,
    }).activeEligible, false);
  }

  // superseded winner: A wins but its only two evidence rows are retracted.
  {
    const h = makeHarness(t);
    const contradiction = createContradictionService({ repository: h.repo, now: () => h.clock.now });
    const p = makeDisputedPair(h);
    h.clock.now = LATER;
    assert.equal(h.lifecycle.retractEvidence(p.aEvidence[0], 'owner', '撤回 A 证据 1').ok, true);
    assert.equal(h.lifecycle.retractEvidence(p.aEvidence[1], 'owner', '撤回 A 证据 2').ok, true);
    const resolved = contradiction.resolve({
      opKey: nextOp('resolve-superseded'),
      contradictionId: p.contradictionId,
      resolution: 'superseded',
      winnerRecordId: p.aRecordId,
    });
    assert.equal(resolved.ok, true, JSON.stringify(resolved));
    const a = h.repo.getRecord(p.aRecordId);
    assert.equal(a.state, 'provisional', 'a winner with retracted evidence cannot be active');
    assert.equal(a.confidence, 0.3);
    assert.equal(h.repo.getRecord(p.bRecordId).state, 'superseded');
    assert.equal(h.repo.getContradiction(p.contradictionId).resolution, 'superseded');
  }

  // retracted resolution: B is retracted, A is the restored non-retracted side.
  {
    const h = makeHarness(t);
    const contradiction = createContradictionService({ repository: h.repo, now: () => h.clock.now });
    const p = makeDisputedPair(h);
    h.clock.now = LATER;
    assert.equal(h.lifecycle.retractEvidence(p.aEvidence[0], 'owner', '撤回 A 证据 1').ok, true);
    assert.equal(h.lifecycle.retractEvidence(p.aEvidence[1], 'owner', '撤回 A 证据 2').ok, true);
    const resolved = contradiction.resolve({
      opKey: nextOp('resolve-retracted'),
      contradictionId: p.contradictionId,
      resolution: 'retracted',
      retractedRecordIds: [p.bRecordId],
    });
    assert.equal(resolved.ok, true, JSON.stringify(resolved));
    const a = h.repo.getRecord(p.aRecordId);
    assert.equal(a.state, 'provisional', 'the restored side is still clamped by current evidence');
    assert.equal(a.confidence, 0.3);
    assert.equal(h.repo.getRecord(p.bRecordId).state, 'retracted');
    assert.equal(h.repo.getContradiction(p.contradictionId).resolution, 'retracted');
  }
});

// ---------------------------------------------------------------------------
// 12. B1 via consolidate-service.resolveContradiction
// ---------------------------------------------------------------------------

test('B1 regression — consolidate resolveContradiction after retracting A evidence clamps the restored record to provisional 0.3', (t) => {
  const h = makeHarness(t);
  const p = makeDisputedPair(h);
  const consolidate = createConsolidateService({
    repository: h.repo,
    now: () => h.clock.now,
    ownerId: 'owner-1',
  });
  h.clock.now = LATER;
  assert.equal(h.lifecycle.retractEvidence(p.aEvidence[0], 'owner', '撤回 A 证据 1').ok, true);
  assert.equal(h.lifecycle.retractEvidence(p.aEvidence[1], 'owner', '撤回 A 证据 2').ok, true);
  assert.equal(h.repo.getRecord(p.aRecordId).confidence, 0.3);

  const plan = {
    ownerId: 'owner-1',
    sessionId: 'sess-1',
    channelId: 'owner:desk',
    generation: 'gen-1',
    actions: [{
      type: 'resolveContradiction',
      contradictionId: p.contradictionId,
      resolution: 'dismissed',
    }],
  };
  const dry = consolidate.dryRun(plan);
  assert.equal(dry.ok, true, JSON.stringify(dry));
  const applied = consolidate.apply({
    ...plan,
    baseRevision: dry.revision,
    opKey: nextOp('consolidate-resolve'),
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));

  const a = h.repo.getRecord(p.aRecordId);
  assert.equal(a.state, 'provisional', 'consolidate must not resurrect active from the old dispute audit');
  assert.equal(a.confidence, 0.3);
  assert.equal(h.repo.getRecord(p.bRecordId).state, 'active');
  assert.equal(h.repo.getContradiction(p.contradictionId).state, 'dismissed');
});
