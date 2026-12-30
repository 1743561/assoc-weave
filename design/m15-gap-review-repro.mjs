/**
 * Independent reviewer probe (not part of the test suite).
 *
 * Shows the unresolved cross-service hole flagged in m15-gap-review.md:
 * evidence retracted while two records are disputed is not re-evaluated when
 * Contradiction.resolve() restores the pre-dispute state. The record returns
 * to `active` with its old confidence even though both linked evidence rows
 * are `retracted` (activeEligible=false).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Repository } from '../src/storage/repository.mjs';
import { POLICY_VERSION } from '../src/core/constants.mjs';
import { createWriteService } from '../src/services/write-service.mjs';
import { createEvidenceLifecycleService } from '../src/services/evidence-lifecycle.mjs';
import { createContradictionService } from '../src/services/contradiction-service.mjs';
import { computeConfidence } from '../src/services/confidence.mjs';

const NOW = '2027-01-01T00:00:00.000Z';
const later = '2027-01-01T01:00:00.000Z';
const dir = mkdtempSync(path.join(os.tmpdir(), 'fm-gap-review-'));
const clock = { now: NOW };
const repo = new Repository(path.join(dir, 'review.sqlite'), { now: () => clock.now });
const write = createWriteService({ store: repo, now: () => clock.now, allowActive: true });
const lifecycle = createEvidenceLifecycleService({ repository: repo, now: () => clock.now });
const contradiction = createContradictionService({ repository: repo, now: () => clock.now });

let n = 0;
const op = (label) => `review-${label}-${++n}`;
const newId = (prefix) => `${prefix}_review_${++n}`;
let seq = 0;

function openQuestion(label) {
  const herWords = `问题 ${label}：渡鸦真的能记住人脸吗？`;
  const res = write.openQuestion({
    opKey: op(`open-${label}`),
    channelId: 'owner:desk',
    herWords,
    whyInteresting: `我想知道 ${label}`,
    gap: { known: ['渡鸦会认人'], missing: '能记多久', guesses: [] },
    whyNow: '这一轮她自己问起',
  });
  if (!res.ok) throw new Error(JSON.stringify(res));
  return res.questionId;
}

function addEvidence(questionId, label, strong = true) {
  seq += 1;
  const id = `ev_review_${label}_${seq}`;
  const inquiryId = `inq_review_${label}_${seq}`;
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
    id,
    questionId,
    inquiryId,
    kind: 'web',
    url: `https://example.test/${id}`,
    title: `source ${id}`,
    quote: `quote ${id}`,
    accessedAt: NOW,
    verification: strong ? 'snapshot_verified' : 'attested_by_her',
    snapshotHash: strong ? `hash-${id}` : null,
    snapshotRef: strong ? `ref-${id}` : null,
    sourceRef: null,
    credibility: strong ? 0.8 : 0.4,
    staleAt: null,
    supersedes: null,
    state: 'active',
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

function appraise(questionId, label) {
  const res = write.appraiseAndCommit({
    opKey: op(`appraise-${label}`),
    questionId,
    herWords: `原话 ${label}`,
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: `gist ${label}` },
  });
  if (!res.ok) throw new Error(JSON.stringify(res));
  return res;
}

const qA = openQuestion('A');
const eA1 = addEvidence(qA, 'A1');
const eA2 = addEvidence(qA, 'A2');
const a = appraise(qA, 'A');
const qB = openQuestion('B');
const eB1 = addEvidence(qB, 'B1');
const eB2 = addEvidence(qB, 'B2');
const b = appraise(qB, 'B');
const recordA = a.recordId;
const recordB = b.recordId;
console.log('initial', {
  A: { state: repo.getRecord(recordA).state, confidence: repo.getRecord(recordA).confidence },
  B: { state: repo.getRecord(recordB).state, confidence: repo.getRecord(recordB).confidence },
});

const opened = contradiction.open({ opKey: op('contra-open'), recordIds: [recordA, recordB] });
console.log('open contradiction', opened.ok, opened.contradictionId);
if (!opened.ok) throw new Error(JSON.stringify(opened));
const contradictionId = opened.contradictionId;

clock.now = later;
for (const [id, label] of [[eA1, 'A1'], [eA2, 'A2']]) {
  const out = lifecycle.retractEvidence(id, 'owner', `retract ${label} (disputed-record probe)`);
  console.log('retract', id, { ok: out.ok, changed: out.changed, recordChanges: out.recordChanges });
  if (!out.ok || !out.changed) throw new Error(JSON.stringify(out));
}
console.log('after retract (disputed records untouched by design)', {
  A: { state: repo.getRecord(recordA).state, confidence: repo.getRecord(recordA).confidence },
  evidence: repo.listEvidenceForRecord(recordA).map((e) => [e.id, e.state]),
});

clock.now = '2027-01-01T02:00:00.000Z';
const resolved = contradiction.resolve({
  opKey: op('contradiction-resolve-dismissed'),
  contradictionId,
  resolution: 'dismissed',
});
console.log('resolve dismissed', resolved.ok, resolved.code ?? '', resolved.detail ?? '');
if (!resolved.ok) throw new Error(JSON.stringify(resolved));

const afterA = repo.getRecord(recordA);
const evidenceAfter = repo.listEvidenceForRecord(recordA);
const recomputed = computeConfidence(evidenceAfter, { now: clock.now, allowActive: true });
console.log('RESULT_AFTER_DISMISSED', {
  recordId: recordA,
  state: afterA.state,
  confidence: afterA.confidence,
  evidence: evidenceAfter.map((e) => [e.id, e.state]),
  actualActiveEligible: recomputed.activeEligible,
  actualConfidence: recomputed.confidence,
  invariantViolated: afterA.state === 'active' && recomputed.activeEligible !== true,
});

repo.close();
rmSync(dir, { recursive: true, force: true });
