import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecallService } from '../src/services/recall-service.mjs';
import { createAssociationService } from '../src/services/association-service.mjs';

const NOW = '2026-12-31T00:00:00.000Z';
const context = { sessionId: 'synthetic-session', context: { channelId: 'owner:desk' }, mode: 'companion' };
function record(id, gist, overrides = {}) {
  return {
    id, gist, herWords: gist, kind: 'semantic', entry: 'curiosity', domain: 'shared',
    confidence: 0.7, importance: 0.5, storageStrength: 0.5, retrievalStrength: 0.5,
    state: 'active', scope: 'owner:desk', curiosityState: 'fresh',
    createdAt: NOW, updatedAt: NOW, evidenceIds: [], ...overrides,
  };
}
function store(records, edges = [], blocked = [], tombstones = []) {
  const byId = new Map(records.map(row => [row.id, row]));
  return {
    findRecords: () => records,
    findQuestions: () => [],
    findAssociationEdges: () => edges,
    findDoNotMentions: () => blocked.map(id => ({
      state: 'active', scope: 'owner:desk', target: { kind: 'record', ref: id },
    })),
    getRecord: id => byId.get(id) ?? null,
    getTombstone: id => tombstones.includes(id) ? { id } : null,
  };
}
const compareHits = (left, right) =>
  right.score - left.score ||
  right.retrievalStrength - left.retrievalStrength ||
  right.importance - left.importance ||
  (left.record.createdAt < right.record.createdAt ? -1 : left.record.createdAt > right.record.createdAt ? 1 : 0) ||
  (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);

// Exercise many >50 matching records, all ranking tie-breakers, exact
// total count and topK=0. Construct the reference by independently scoring
// each individual row, then using the former full-sort comparator.
test('bounded recall agrees with full-sort ranking and retains candidateCount', () => {
  const rows = Array.from({ length: 200 }, (_, i) => record('synthetic-' + String(199 - i).padStart(3, '0'), '桂花乌龙', {
    importance: (i % 3) / 2, retrievalStrength: (i % 5) / 4,
    createdAt: i % 2 ? '2026-12-01T00:00:00.000Z' : NOW,
  }));
  const request = { ...context, query: '桂花 乌龙' };
  const reference = rows.map(row => createRecallService({ store: store([row]), now: () => NOW }).recall({ ...request, topK: 1 }).hits[0]).sort(compareHits);
  const recall = createRecallService({ store: store(rows), now: () => NOW });
  for (const topK of [0, 1, 2, 5, 17, 50]) {
    const result = recall.recall({ ...request, topK });
    assert.equal(result.ok, true);
    assert.equal(result.candidateCount, rows.length);
    assert.deepEqual(result.hits, reference.slice(0, topK));
    assert.deepEqual(result.files.map(file => file.recordId), reference.slice(0, topK).map(hit => hit.id));
  }
});

test('indexed association preserves edge order, one hop, tie handling and read-side filters', () => {
  const seeds = Array.from({ length: 12 }, (_, i) => record('seed-' + String(i).padStart(2, '0'), '桂花乌龙'));
  const targets = [
    record('target-a', '咖啡店'),
    record('target-b', '雨天散步'),
    record('hidden-scope', '外部工作区', { scope: 'workspace:external' }),
    record('hidden-dnm', '禁止提及'),
    record('hidden-tombstone', '已经遗忘'),
    record('hidden-paused', '暂停', { paused: true }),
    record('hidden-expired', '过期', { expiresAt: '2026-12-01T00:00:00.000Z' }),
    record('z-two-hop', '二跳'),
  ];
  const e = (id, fromRecordId, toRecordId, strength = 1) => ({
    id, fromRecordId, toRecordId, strength, relation: 'thematic', why: id,
  });
  const edges = [
    null,
    e('first-tie', 'seed-00', 'target-a'),
    e('second-tie', 'target-a', 'seed-00'),
    e('later-seed', 'seed-01', 'target-a'),
    e('reverse-edge', 'target-b', 'seed-11', 0.9),
    e('self-loop', 'seed-00', 'seed-00'),
    ...targets.filter(row => row.id.startsWith('hidden-')).map(row => e(row.id, 'seed-00', row.id)),
    e('two-hop', 'target-a', 'z-two-hop'),
  ];
  let seq = 0;
  const service = createAssociationService({
    store: store([...seeds, ...targets], edges, ['hidden-dnm'], ['hidden-tombstone']),
    now: () => NOW,
    newId: prefix => prefix + '-' + (++seq),
  });
  const req = { ...context, turnId: 'synthetic-turn', opKey: 'synthetic-op', cue: '桂花 乌龙', limit: 2 };
  const result = service.associate(req);
  assert.equal(result.ok, true);
  assert.deepEqual(result.candidates.map(c => [c.targetMemoryId, c.edgeId]), [
    ['target-a', 'first-tie'], ['target-b', 'reverse-edge'],
  ]);
  assert.equal(result.gate.allowance, 1);
  const replay = service.associate(req);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.candidates, result.candidates);
});
