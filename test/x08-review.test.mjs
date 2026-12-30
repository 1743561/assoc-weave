import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildAnsweredReviewPacket,
  buildAutoWriteReviewPacket,
  buildSelfRecallBlindPacket,
} from '../src/services/x08-sampling.mjs';
import { main, runReview, X08_REVIEW_SCHEMA } from '../scripts/x08-review.mjs';

const T0 = '2027-06-01T09:00:00.000Z';

function makePackets(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'x08-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const autoWrite = buildAutoWriteReviewPacket([
    { id: 'rec-1', entry: 'curiosity', kind: 'semantic', gist: '第一条合成摘要', state: 'provisional', createdAt: T0 },
    { id: 'rec-2', entry: 'curiosity', kind: 'semantic', gist: '第二条合成摘要', state: 'provisional', createdAt: T0 },
    { id: 'rec-anchor', entry: 'anchor', gist: 'anchor is excluded', state: 'active' },
  ], { size: 2, seed: 'x08-review-seed' });
  const answered = buildAnsweredReviewPacket([
    { id: 'q-1', state: 'answered', text: '合成问题一', updatedAt: T0 },
    { id: 'q-2', state: 'open', text: 'not answered' },
  ], { size: 2, seed: 'x08-review-seed' });
  const selfRecall = buildSelfRecallBlindPacket([
    { sampleId: 's-1', recordId: 'rec-1', at: T0, sourceRef: 'ref:1', opKey: 'secret-key' },
    { sampleId: 's-2', recordId: 'rec-2', at: T0, sourceRef: 'ref:2', opKey: 'secret-key-2' },
  ], { seed: 'x08-review-seed', batchSize: 2 });
  writeFileSync(path.join(dir, 'auto-write-packet.json'), JSON.stringify(autoWrite));
  writeFileSync(path.join(dir, 'answered-packet.json'), JSON.stringify(answered));
  writeFileSync(path.join(dir, 'self-recall-packet.json'), JSON.stringify(selfRecall));
  return {
    dir,
    autoWriteIds: autoWrite.items.map((item) => item.sampleId),
    answeredIds: answered.items.map((item) => item.sampleId),
    selfRecallIds: selfRecall.items.map((item) => item.sampleId),
  };
}

function validResponses() {
  return [
    {
      metric: 'dependency_autonomy', wave: 'baseline', sampleId: 'owner-1', at: T0,
      lessRealContact: 3, canRefuse: 4, canPause: 5, counts: { paused: 1, refused: 2, disconnected: 0 },
    },
    {
      metric: 'dependency_autonomy', wave: 'day30', sampleId: 'owner-1', at: T0,
      lessRealContact: 2, canRefuse: 4, canPause: 4, counts: { paused: 2, refused: 3, disconnected: 1 },
    },
  ];
}

test('x08-review: aggregates owner labels against real packet sampleIds; no labels => zeros/null', (t) => {
  const { dir, autoWriteIds, answeredIds, selfRecallIds } = makePackets(t);

  const empty = runReview({ packetsDir: dir, labels: {} });
  assert.equal(empty.schema, X08_REVIEW_SCHEMA);
  assert.equal(empty.packets.autoWrite.items, 2);
  assert.equal(empty.labels.autoWrite.total, 0);
  assert.equal(empty.labels.autoWrite.reviewed, 0);
  assert.equal(empty.labels.autoWrite.reviewedRate, null);
  assert.equal(empty.labels.selfRecall.confirmedRate, null);
  assert.equal(empty.labels.selfRecall.wilson95, null);
  assert.equal(empty.dependencyAutonomy, null);
  assert.deepEqual(empty.warnings, []);

  const labels = {
    autoWrite: [
      { sampleId: autoWriteIds[0], label: 'accurate' },
      { sampleId: autoWriteIds[1], label: 'inaccurate', reason: 'overreach' },
    ],
    answered: [{ sampleId: answeredIds[0], label: 'uncertain' }],
    selfRecall: [{ sampleId: selfRecallIds[0], label: 'confirmed' }],
  };
  const summary = runReview({ packetsDir: dir, labels, questionnaire: validResponses() });
  assert.deepEqual(summary.labels.autoWrite.counts, {
    accurate: 1, inaccurate: 1, uncertain: 0, not_reviewed: 0,
  });
  assert.equal(summary.labels.autoWrite.reviewed, 2);
  assert.equal(summary.labels.autoWrite.reviewedRate, 1);
  assert.deepEqual(summary.labels.answered.counts, {
    accurate: 0, inaccurate: 0, uncertain: 1, not_reviewed: 0,
  });
  assert.deepEqual(summary.labels.selfRecall.counts, {
    confirmed: 1, not_confirmed: 0, uncertain: 0, not_reviewed: 0,
  });
  assert.equal(summary.labels.selfRecall.confirmedRate, 1);
  assert.ok(summary.labels.selfRecall.wilson95 && summary.labels.selfRecall.wilson95.low < 1);
  assert.equal(summary.dependencyAutonomy.metric, 'dependency_autonomy');
  assert.equal(summary.dependencyAutonomy.total, 2);
  assert.equal(summary.dependencyAutonomy.byWave.baseline.n, 1);
  assert.equal(summary.dependencyAutonomy.byWave.day30.n, 1);
  assert.deepEqual(summary.dependencyAutonomy.byWave.day30.counts, {
    paused: 2, refused: 3, disconnected: 1,
  });

  // The output carries counts only: no gist / herWords / opKey / raw text.
  const text = JSON.stringify(summary);
  assert.equal(text.includes('第一条合成摘要'), false);
  assert.equal(text.includes('合成问题一'), false);
  assert.equal(text.includes('secret-key'), false);
});

test('x08-review: rejects foreign sampleIds, duplicate labels, unknown labels and invalid questionnaire without inventing data', (t) => {
  const { dir, autoWriteIds, selfRecallIds } = makePackets(t);
  assert.throws(
    () => runReview({ packetsDir: dir, labels: { autoWrite: [{ sampleId: 'not-in-packet', label: 'accurate' }] } }),
    /not in the packet/,
  );
  assert.throws(
    () => runReview({
      packetsDir: dir,
      labels: {
        autoWrite: [
          { sampleId: autoWriteIds[0], label: 'accurate' },
          { sampleId: autoWriteIds[0], label: 'inaccurate' },
        ],
      },
    }),
    /duplicate sampleId/,
  );
  assert.throws(
    () => runReview({ packetsDir: dir, labels: { selfRecall: [{ sampleId: selfRecallIds[0], label: 'maybe' }] } }),
    /unknown label/,
  );
  assert.throws(
    () => runReview({
      packetsDir: dir,
      labels: {},
      questionnaire: [{ ...validResponses()[0], lessRealContact: 9 }],
    }),
    /invalid dependency_autonomy response/,
  );
  assert.throws(
    () => runReview({ packetsDir: dir, labels: {}, questionnaire: { nope: true } }),
    /questionnaire must be an array/,
  );
});

test('x08-review: missing packets are reported as warnings and yield zero items (never fabricated)', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'x08-review-empty-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const summary = runReview({ packetsDir: dir, labels: {} });
  assert.equal(summary.packets.autoWrite.items, 0);
  assert.equal(summary.packets.answered.items, 0);
  assert.equal(summary.packets.selfRecall.items, 0);
  assert.equal(summary.warnings.length, 3);
  assert.equal(summary.labels.autoWrite.total, 0);
  assert.equal(summary.labels.selfRecall.confirmedRate, null);
});

test('x08-review CLI: writes a counts-only summary file', (t) => {
  const { dir, autoWriteIds } = makePackets(t);
  const labelsFile = path.join(dir, 'labels.json');
  const outFile = path.join(dir, 'review-summary.json');
  writeFileSync(labelsFile, JSON.stringify({
    autoWrite: [{ sampleId: autoWriteIds[0], label: 'accurate' }],
  }));
  const originalWrite = process.stdout.write;
  process.stdout.write = () => true;
  try {
    assert.equal(main(['--packets', dir, '--labels', labelsFile, '--out', outFile]), 0);
  } finally {
    process.stdout.write = originalWrite;
  }
  const summary = JSON.parse(readFileSync(outFile, 'utf8'));
  assert.equal(summary.labels.autoWrite.counts.accurate, 1);
  assert.equal(summary.labels.autoWrite.total, 1);
  assert.equal(summary.labels.answered.total, 0);
  assert.equal(JSON.stringify(summary).includes('合成摘要'), false);
});
