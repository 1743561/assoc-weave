import test from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { computeConfidence } from '../src/services/confidence.mjs';
import { createWriteService } from '../src/services/write-service.mjs';

// Round-2 independent bug-hunt repros. These tests assert the behaviour the
// design requires, so they fail until the findings in
// design/bug-hunt-m1-round2.md are fixed. Databases are in-memory only.
const NOW = '2026-12-27T04:00:00.000Z';
const REVIEW_AT = '2027-01-26T04:00:00.000Z';
const OPEN = Object.freeze({
  channelId: 'owner:desk',
  herWords: '她原样说出的好奇',
  whyInteresting: '为什么想知道',
  gap: { known: [], missing: '还缺的那部分', guesses: [] },
  whyNow: '这一轮她自己问起',
});

function harness(options = {}) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  let sequence = 0;
  const service = createWriteService({
    store: repo,
    now: () => NOW,
    newId: (prefix) => `${prefix}_${++sequence}`,
    ...options,
  });
  return { db, repo, service };
}

function openQuestion(service, opKey, overrides = {}) {
  return service.openQuestion({ ...OPEN, opKey, ...overrides });
}

test('R2-F1 idempotency receipt must not persist raw record/appraisal text', (t) => {
  const h = harness();
  t.after(() => h.repo.close());
  const opened = openQuestion(h.service, 'r2-f1-open');
  assert.equal(opened.ok, true);

  const secret = '只该留在 canonical 里的私密原话';
  const candidate = '只该留在 canonical 里的候选 gist';
  const result = h.service.appraiseAndCommit({
    opKey: 'r2-f1-appraise',
    questionId: opened.question.id,
    herWords: secret,
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: candidate },
  });
  assert.equal(result.ok, true);

  const row = h.db
    .prepare('SELECT result_json AS resultJson FROM aw_idempotency WHERE op_key = ?')
    .get('r2-f1-appraise');
  assert.ok(row && typeof row.resultJson === 'string');

  // Design: aw_idempotency stores ids/digests, never body text.
  assert.equal(
    row.resultJson.includes(secret) || row.resultJson.includes(candidate),
    false,
    `aw_idempotency.result_json 泄漏正文: ${row.resultJson}`,
  );
});

test('R2-F2 transient confidence UNAVAILABLE must not be memoized or advance question state', (t) => {
  let broken = true;
  let policyCalls = 0;
  const h = harness({
    confidencePolicy: () => {
      policyCalls += 1;
      if (broken) throw new Error('transient policy failure');
      return { confidence: 0.3, recommendedState: 'provisional' };
    },
  });
  t.after(() => h.repo.close());
  const opened = openQuestion(h.service, 'r2-f2-open');
  assert.equal(opened.ok, true);

  const request = {
    opKey: 'r2-f2-appraise',
    questionId: opened.question.id,
    herWords: '我仍然好奇',
    curious: true,
    decision: 'commit',
    resolved: true,
  };
  const first = h.service.appraiseAndCommit(request);
  assert.equal(first.ok, false);
  assert.equal(first.code, 'UNAVAILABLE');

  const stateAfterFailure = h.repo.getQuestion(opened.question.id).state;
  broken = false;
  const retriedWithSameKey = h.service.appraiseAndCommit(request);

  assert.deepEqual(
    {
      stateAfterFailure,
      retryOk: retriedWithSameKey.ok,
      retryCode: retriedWithSameKey.code,
      policyCalls,
    },
    {
      stateAfterFailure: 'open',
      retryOk: true,
      retryCode: undefined,
      policyCalls: 2,
    },
    'UNAVAILABLE 被当成已完成的幂等结果；重试同 opKey 仍回放失败，且状态已 answered',
  );
});

test('R2-F3 answered/retired question must not be reopened in place by appraise_and_commit', (t) => {
  const h = harness();
  t.after(() => h.repo.close());
  const opened = openQuestion(h.service, 'r2-f3-open');
  assert.equal(opened.ok, true);

  const done = h.service.appraiseAndCommit({
    opKey: 'r2-f3-resolve',
    questionId: opened.question.id,
    herWords: '我先记下这个答案',
    curious: true,
    decision: 'commit',
    resolved: true,
  });
  assert.equal(done.ok, true);
  assert.equal(h.repo.getQuestion(opened.question.id).state, 'answered');
  assert.equal(h.repo.getInterest(opened.interest.id).state, 'answered');

  const again = h.service.appraiseAndCommit({
    opKey: 'r2-f3-again',
    questionId: opened.question.id,
    herWords: '我又想追问了',
    curious: true,
    decision: 'skip',
  });
  assert.equal(
    h.repo.getQuestion(opened.question.id).state,
    'answered',
    `answered 题被同一条 appraise 改回 open（again.ok=${again.ok}, code=${again.code}；应拒绝或新建 OpenQuestion）`,
  );
  assert.equal(h.repo.getInterest(opened.interest.id).state, 'answered');
});

test('R2-F4 unknown origin encounter must be INVALID, not leak a raw SQLite error code', (t) => {
  const h = harness();
  t.after(() => h.repo.close());
  const result = h.service.openQuestion({
    ...OPEN,
    opKey: 'r2-f4-open',
    curious: true,
    origin: 'encounter',
    originEncounterId: 'encounter-does-not-exist',
  });
  assert.equal(result.ok, false);
  assert.equal(
    result.code,
    'INVALID',
    `actual code=${result.code}; detail=${result.detail}`,
  );
  assert.equal(h.repo.findQuestions({}).length, 0);
  assert.equal(h.repo.getIdempotency('r2-f4-open'), null);
});

test('R2-F5 one snapshot_verified plus one attested piece must not become active-eligible', () => {
  const accessedAt = '2026-12-26T12:00:00.000Z';
  const snapshot = {
    id: 'r2-f5-snapshot',
    kind: 'web',
    url: 'https://example.test/r2-f5-snapshot',
    quote: 'verified external quote',
    accessedAt,
    verification: 'snapshot_verified',
    snapshotHash: 'sha256:r2-f5',
    snapshotRef: 'snapshot:r2-f5',
    state: 'active',
  };
  const attested = {
    id: 'r2-f5-attested',
    kind: 'said',
    quote: 'her unverified retelling',
    accessedAt,
    verification: 'attested_by_her',
    state: 'active',
  };

  const result = computeConfidence([snapshot, attested], {
    now: NOW,
    allowActive: true,
  });
  assert.equal(result.counts.snapshotVerified, 1);
  assert.equal(result.counts.attested, 1);
  assert.equal(result.confidence, 0.7);
  assert.equal(
    result.activeEligible,
    false,
    '一条 snapshot_verified 靠另一条 attested 才凑到 0.7，却被允许 active',
  );
  assert.equal(result.recommendedState, 'provisional');
});
