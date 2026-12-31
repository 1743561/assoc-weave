import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildHarnessNativeMemoryPacket,
  X08_HARNESS_EVIDENCE_SNIPPET_MAX,
  X08_HARNESS_PACKET_SCHEMA,
} from '../src/services/x08-harness-sampling.mjs';

function rows(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: `mem-${String(i + 1).padStart(3, '0')}`,
    kind: i % 2 === 0 ? 'preference' : 'fact',
    content: `真实记忆内容 ${i + 1}`,
    confidence: 0.6 + (i % 4) * 0.1,
    scope: i % 3 === 0 ? 'global' : 'project',
    status: 'active',
    createdAt: 1796130088809 + i * 1000,
    accessCount: i % 5 === 0 ? 1 : 0,
    readCount: 0,
    evidence: JSON.stringify([
      { sessionId: 'session-x', seq: 100 + i, snippet: 's'.repeat(500) },
      { sessionId: 'session-y', seq: 200 + i, snippet: `证据 ${i + 1}` },
    ]),
  }));
}

test('X-08 harness pilot: deterministic 20-of-N sample from active native memories, fields and evidence truncated', () => {
  const input = rows(123);
  const snapshot = JSON.stringify(input);
  const packet = buildHarnessNativeMemoryPacket(input);
  assert.equal(packet.schema, X08_HARNESS_PACKET_SCHEMA);
  assert.equal(packet.packet, 'x08-harness-native-memory-pilot-review');
  assert.match(packet.source, /harness native memory/);
  assert.match(packet.source, /NOT associative-memory/);
  assert.equal(packet.requestedSize, 20);
  assert.equal(packet.eligible, 123);
  assert.equal(packet.sampled, 20);
  assert.equal(packet.items.length, 20);
  assert.equal(new Set(packet.items.map((i) => i.sampleId)).size, 20);
  assert.equal(new Set(packet.items.map((i) => i.memoryId)).size, 20);
  for (const item of packet.items) {
    assert.match(item.sampleId, /^x08hn_[0-9a-f]{16}$/);
    assert.ok(item.memoryId.startsWith('mem-'));
    assert.ok(item.content.startsWith('真实记忆内容'));
    assert.ok(item.kind === 'fact' || item.kind === 'preference');
    assert.ok(typeof item.at === 'string' && item.at.endsWith('Z'));
    assert.equal(item.evidenceCount, 2);
    assert.equal(item.evidence.length, 2);
    for (const ev of item.evidence) {
      assert.equal(typeof ev.seq, 'number');
      assert.ok(ev.snippet.length <= X08_HARNESS_EVIDENCE_SNIPPET_MAX);
      assert.equal('sessionId' in ev, false, 'sessionId is not copied into the packet');
    }
    assert.equal('herWords' in item, false);
  }
  const again = buildHarnessNativeMemoryPacket(input);
  assert.deepEqual(packet.items.map((i) => i.sampleId), again.items.map((i) => i.sampleId));
  assert.equal(JSON.stringify(input), snapshot, 'input rows must not be mutated');
  assert.match(packet.note, /not X-08 associative-memory evidence/);
  assert.equal(Object.isFrozen(packet), true);
});

test('X-08 harness pilot: filters non-active/empty rows, supports no-evidence, never fabricates up to size', () => {
  const all = [
    ...rows(3),
    { ...rows(1)[0], id: 'mem-inactive', status: 'archived' },
    { ...rows(1)[0], id: 'mem-empty', content: '   ' },
    { ...rows(1)[0], id: 'mem-no-evidence', evidence: 'not-json' },
  ];
  const packet = buildHarnessNativeMemoryPacket(all, { size: 20, includeEvidence: false });
  assert.equal(packet.eligible, 4);
  assert.equal(packet.sampled, 4, 'fewer eligible rows yields fewer samples, not fabricated ones');
  for (const item of packet.items) {
    assert.equal('evidence' in item, false);
    assert.equal('evidenceCount' in item, true);
  }
  const noEv = packet.items.find((i) => i.memoryId === 'mem-no-evidence');
  assert.equal(noEv.evidenceCount, 0);

  const small = buildHarnessNativeMemoryPacket(rows(3), { size: 20 });
  assert.equal(small.eligible, 3);
  assert.equal(small.sampled, 3);
  const empty = buildHarnessNativeMemoryPacket([]);
  assert.equal(empty.sampled, 0);
  assert.deepEqual(empty.items, []);

  assert.throws(() => buildHarnessNativeMemoryPacket(null), TypeError);
  assert.throws(() => buildHarnessNativeMemoryPacket(rows(3), { size: -1 }), RangeError);
});
