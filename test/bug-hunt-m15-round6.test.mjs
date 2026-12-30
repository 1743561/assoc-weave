// Independent bug-hunt repros for the 2026-12-27 wave:
//   M15-06 encounter-service, M15-07 dnm.mjs, M2-03 cleanup + migration 002.
//
// Run: node --test --test-concurrency=1 --test-isolation=none test/bug-hunt-m15-round6.test.mjs
//
// Every test opens its own private :memory: SQLite database with fixed times
// and writes no files. The failing assertions describe the rule the builder
// report / design claims; the findings are in design/bug-hunt-m15-round6.md.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createEncounterService } from '../src/services/encounter-service.mjs';
import { createWriteService } from '../src/services/write-service.mjs';
import { createControlService } from '../src/services/control-service.mjs';
import { createRecallService } from '../src/services/recall-service.mjs';
import { filterVectorCandidateIds } from '../src/services/cleanup-service.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { openDb } from '../src/storage/sqlite.mjs';

const T0 = '2027-10-01T09:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSION = 'desk-r6';

function makeMemory(t, start = T0) {
  const clock = { now: start };
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => clock.now });
  t.after(() => repo.close());
  let seq = 0;
  const newId = (prefix) => `${prefix}_r6_${++seq}`;
  return { clock, db, repo, newId };
}

function makeEncounterWorld(t) {
  const w = makeMemory(t);
  w.write = createWriteService({ store: w.repo, now: () => w.clock.now, newId: w.newId });
  w.encounter = createEncounterService({
    store: w.repo,
    writeService: w.write,
    now: () => w.clock.now,
    newId: w.newId,
  });
  return w;
}

function recordRow(overrides = {}) {
  return {
    kind: 'semantic',
    entry: 'curiosity',
    domain: 'world',
    gist: '普通的内容 甲',
    herWords: '普通的原话 乙',
    confidence: 0.5,
    importance: 0.5,
    storageStrength: 0.5,
    retrievalStrength: 1.0,
    state: 'active',
    validFrom: '2027-01-01T00:00:00.000Z',
    scope: OWNER_DESK,
    curiosityState: 'fresh',
    lastTouchedAt: T0,
    touchCount: 0,
    touchKinds: [],
    policyVersion: 'v1',
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function addRecord(repo, id, overrides = {}) {
  return repo.insertRecord({ id, ...recordRow(overrides) });
}

function ownerReq(extra = {}) {
  return { sessionId: SESSION, context: { channelId: OWNER_DESK }, ...extra };
}

// ---------------------------------------------------------------------------
// BH-R6-1 (medium) — the encounter daily cap is bypassed by the write path it
// says is counted: writeService.openQuestion({origin:'encounter'}) itself.
// ---------------------------------------------------------------------------

test('BH-R6-1: a second encounter-origin open_question in one UTC day must be refused (daily cap)', (t) => {
  const w = makeEncounterWorld(t);
  const first = w.encounter.recordEncounter({
    opKey: 'r6-bypass-record-1',
    sourceKind: 'world_look',
    sourceRef: 'r6:source:1',
    observedCue: '第一次看见的东西',
  });
  const second = w.encounter.recordEncounter({
    opKey: 'r6-bypass-record-2',
    sourceKind: 'world_look',
    sourceRef: 'r6:source:2',
    observedCue: '第二次看见的东西',
  });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);

  const q1 = w.write.openQuestion({
    opKey: 'r6-bypass-direct-1',
    herWords: '第一个邂逅问题？',
    whyNow: '她看见了第一次的东西',
    gap: { missing: '第一次的缺口' },
    curious: true,
    origin: 'encounter',
    originEncounterId: first.encounterId,
  });
  assert.equal(q1.ok, true, JSON.stringify(q1));

  const q2 = w.write.openQuestion({
    opKey: 'r6-bypass-direct-2',
    herWords: '第二个邂逅问题？',
    whyNow: '她看见了第二次的东西',
    gap: { missing: '第二次的缺口' },
    curious: true,
    origin: 'encounter',
    originEncounterId: second.encounterId,
  });
  assert.equal(
    q2.ok,
    false,
    `the same UTC day accepted a 2nd encounter-origin question through the write path: ${JSON.stringify(q2)}`,
  );
  assert.equal(q2.code, 'DAILY_LIMIT');
});

// ---------------------------------------------------------------------------
// BH-R6-2 (low) — createEncounterService({ttlMs}) exposes ttlMs but
// createEncounter() hard-codes 24h, so the option (and provider
// encounterTtlMs) silently does nothing.
// ---------------------------------------------------------------------------

test('BH-R6-2: createEncounterService({ttlMs:1000}) must make record_encounter use that TTL', (t) => {
  const w = makeMemory(t);
  const write = createWriteService({ store: w.repo, now: () => w.clock.now, newId: w.newId });
  const encounter = createEncounterService({
    store: w.repo,
    writeService: write,
    now: () => w.clock.now,
    newId: w.newId,
    ttlMs: 1000,
  });
  assert.equal(encounter.ttlMs, 1000);
  const r = encounter.recordEncounter({
    opKey: 'r6-ttl-record',
    sourceKind: 'world_look',
    sourceRef: 'r6:ttl',
    observedCue: 'ttl option check',
  });
  assert.equal(r.ok, true);
  assert.equal(
    r.encounter.ttlAt,
    new Date(Date.parse(T0) + 1000).toISOString(),
    `ttlMs was accepted but record_encounter still used the hard-coded 24h TTL: ${r.encounter.ttlAt}`,
  );
});

// ---------------------------------------------------------------------------
// BH-R6-3 (medium) — a DoNotMention term present only in question.whyNow /
// gap.known / gap.guesses is not in questionDnmHaystack; the whole question
// object (incl. those fields) comes back from recall.questions.
// ---------------------------------------------------------------------------

test('BH-R6-3: a DNM term in question.whyNow / gap.known must not come back through recall.questions', (t) => {
  const { repo, newId } = makeMemory(t);
  const term = '绝密代号X';
  repo.insertInterest({
    id: 'r6-int-whynow',
    herWords: '普通的好奇',
    whyInteresting: '普通原因',
    fromEventIds: [],
    state: 'open',
    seenAt: T0,
    createdAt: T0,
    updatedAt: T0,
  });
  repo.insertQuestion({
    id: 'r6-q-whynow',
    interestId: 'r6-int-whynow',
    text: '普通问题文本',
    herWords: '普通问题原话',
    gap: { known: [term], missing: '普通缺口', guesses: [term] },
    whyNow: `因为${term}`,
    origin: 'conversation',
    state: 'open',
    askCount: 0,
    createdAt: T0,
    updatedAt: T0,
  });
  const control = createControlService({ store: repo, now: () => T0, newId });
  const added = control.addDoNotMention(ownerReq({
    opKey: 'r6-dnm-whynow-add',
    scope: OWNER_DESK,
    source: 'owner',
    target: { kind: 'term', ref: term },
  }));
  assert.equal(added.ok, true, JSON.stringify(added));

  const recall = createRecallService({ store: repo, now: () => T0 });
  const out = recall.recall(ownerReq({ query: '' }));
  assert.equal(out.ok, true);
  assert.equal(
    JSON.stringify(out.questions).includes(term),
    false,
    `a DNM term only in whyNow/gap.known/gap.guesses still left through recall.questions: ${JSON.stringify(out.questions)}`,
  );
});

// ---------------------------------------------------------------------------
// BH-R6-4 (low-medium) — recordDnmHaystack only covers gist/herWords, but
// recall hits return the hydrated record; a DNM term in anchorSourceRef is
// still readable through the hit.
// ---------------------------------------------------------------------------

test('BH-R6-4: a DNM term in record.anchorSourceRef must not come back inside the recall hit record', (t) => {
  const { repo, newId } = makeMemory(t);
  const term = '绝密代号Y';
  addRecord(repo, 'r6-rec-anchor', {
    entry: 'anchor',
    anchorKind: 'owner_directive',
    anchorSourceRef: `来源：${term} 的指令`,
    ownerConfirmed: 1,
    reviewAt: '2028-01-01T00:00:00.000Z',
  });
  const control = createControlService({ store: repo, now: () => T0, newId });
  const added = control.addDoNotMention(ownerReq({
    opKey: 'r6-dnm-anchor-add',
    scope: OWNER_DESK,
    source: 'owner',
    target: { kind: 'term', ref: term },
  }));
  assert.equal(added.ok, true, JSON.stringify(added));

  const recall = createRecallService({ store: repo, now: () => T0 });
  const out = recall.recall(ownerReq({ query: '普通' }));
  assert.equal(out.ok, true);
  assert.equal(
    JSON.stringify(out.hits).includes(term),
    false,
    `a DNM term only in anchorSourceRef still came back with the recall hit record: ${JSON.stringify(out.hits)}`,
  );
});

// ---------------------------------------------------------------------------
// BH-R6-5 (low) — the vector gate in cleanup-service uses validTo < now
// instead of the hard-filter boundary validTo <= now (recall hides the record).
// ---------------------------------------------------------------------------

test('BH-R6-5: cleanup vector gate must hide a record whose validTo equals now', (t) => {
  const { repo } = makeMemory(t);
  addRecord(repo, 'r6-rec-validto', { validTo: T0 });

  const out = filterVectorCandidateIds(repo, ['r6-rec-validto'], { now: T0, channelId: OWNER_DESK });
  assert.deepEqual(
    out.visible,
    [],
    `validTo == now was still visible to the vector gate: ${JSON.stringify(out)}`,
  );
  assert.equal(out.filtered.some((entry) => entry.recordId === 'r6-rec-validto'), true);

  // Sanity: recall's hard filter already treats validTo == now as invalid.
  const recall = createRecallService({ store: repo, now: () => T0 });
  const recalled = recall.recall(ownerReq({ query: '普通' }));
  assert.equal(recalled.hits.some((hit) => hit.record.id === 'r6-rec-validto'), false);
});

// ---------------------------------------------------------------------------
// BH-R6-6 (low) — an unreadable `now` makes filterVectorCandidateIds skip ALL
// validity checks (fail-open), while recall fails closed on the same clock.
// ---------------------------------------------------------------------------

test('BH-R6-6: cleanup vector gate must fail closed when now is unreadable', (t) => {
  const { repo } = makeMemory(t);
  addRecord(repo, 'r6-rec-badtime', { gist: '坏时钟测试', herWords: '坏时钟测试原话' });

  const out = filterVectorCandidateIds(repo, ['r6-rec-badtime'], {
    now: 'not-a-time',
    channelId: OWNER_DESK,
  });
  assert.deepEqual(
    out.visible,
    [],
    `a bad clock skipped all validity checks and surfaced the candidate: ${JSON.stringify(out)}`,
  );
});

// ---------------------------------------------------------------------------
// BH-R6-7 (low) — deletion_residual substring-scans ids/hashes/meta keys; a
// legitimate one-char body produces a false non-zero residual after a
// completely clean forget.
// ---------------------------------------------------------------------------

test('BH-R6-7: a clean forget of a one-character body must report deletion_residual 0', (t) => {
  const { repo, newId } = makeMemory(t);
  addRecord(repo, 'r6-rec-short', { gist: 'a', herWords: 'b' });
  const control = createControlService({ store: repo, now: () => T0, newId });
  const out = control.deleteRecord(ownerReq({ opKey: 'r6-forget-short', recordId: 'r6-rec-short' }));
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.state, 'forgotten');
  assert.equal(
    out.deletion_residual,
    0,
    `clean forget reported deletion_residual=${out.deletion_residual} from incidental 'a'/'b' substrings in ids/hashes/meta keys`,
  );
});
