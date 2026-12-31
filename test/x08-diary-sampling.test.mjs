import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildDiaryReviewPacket,
  parseDiaryText,
  X08_DIARY_PACKET_SCHEMA,
} from '../src/services/x08-diary-sampling.mjs';

const SAMPLE = [
  '第一段：日记里的真实记忆内容。',
  '',
  '第二段：换行\n也属于同一段。',
  '  ',
  '第三段：最后一段。',
  '',
].join('\n');

test('X-08 diary pilot: parse splits blank-line paragraphs with deterministic ids', () => {
  const items = parseDiaryText(SAMPLE, { date: '2026-11-27' });
  assert.equal(items.length, 3);
  assert.deepEqual(items.map((i) => i.id), ['diary-2026-11-27-p1', 'diary-2026-11-27-p2', 'diary-2026-11-27-p3']);
  assert.equal(items[0].diaryDate, '2026-11-27');
  assert.equal(items[0].paragraph, 1);
  assert.equal(items[1].content, '第二段：换行\n也属于同一段。');
  assert.equal(items[2].chars, '第三段：最后一段。'.length);
  assert.equal(parseDiaryText('', { date: '2026-11-27' }).length, 0);
  assert.equal(parseDiaryText('  \n\n ', {}).length, 0);
  const undated = parseDiaryText('只有一段');
  assert.equal(undated[0].id, 'diary-undated-p1');
  assert.equal(undated[0].diaryDate, null);
  assert.throws(() => parseDiaryText(null), TypeError);
});

test('X-08 diary pilot: deterministic packet samples up to size; never fabricates or mutates input', () => {
  const items = parseDiaryText(SAMPLE, { date: '2026-11-27' });
  const snapshot = JSON.stringify(items);
  const packet = buildDiaryReviewPacket(items, { size: 20, seed: 'diary-seed' });
  assert.equal(packet.schema, X08_DIARY_PACKET_SCHEMA);
  assert.equal(packet.packet, 'x08-diary-memory-pilot-review');
  assert.match(packet.source, /NOT associative-memory/);
  assert.equal(packet.eligible, 3);
  assert.equal(packet.sampled, 3);
  assert.equal(packet.items.length, 3);
  assert.equal(new Set(packet.items.map((i) => i.sampleId)).size, 3);
  for (const item of packet.items) {
    assert.match(item.sampleId, /^x08dy_[0-9a-f]{16}$/);
    assert.equal(item.diaryDate, '2026-11-27');
    assert.ok(Number.isInteger(item.paragraph));
    assert.ok(item.content.length > 0);
    assert.equal('id' in item, false);
  }
  const again = buildDiaryReviewPacket(items, { size: 20, seed: 'diary-seed' });
  assert.deepEqual(packet.items.map((i) => i.sampleId), again.items.map((i) => i.sampleId));
  assert.equal(JSON.stringify(items), snapshot);
  assert.equal(Object.isFrozen(packet), true);

  const many = Array.from({ length: 30 }, (_, i) => ({
    id: `diary-2026-11-${String((i % 28) + 1).padStart(2, '0')}-p${i + 1}`,
    diaryDate: '2026-11-01',
    paragraph: i + 1,
    content: `真实段落 ${i + 1}`,
    chars: 6,
  }));
  const p20 = buildDiaryReviewPacket(many, {});
  assert.equal(p20.requestedSize, 20);
  assert.equal(p20.eligible, 30);
  assert.equal(p20.sampled, 20);
  const pZero = buildDiaryReviewPacket(many, { size: 0 });
  assert.equal(pZero.sampled, 0);
  const empty = buildDiaryReviewPacket([], {});
  assert.equal(empty.sampled, 0);
  assert.deepEqual(empty.items, []);
  assert.throws(() => buildDiaryReviewPacket(null), TypeError);
  assert.throws(() => buildDiaryReviewPacket(many, { size: -1 }), RangeError);
});
