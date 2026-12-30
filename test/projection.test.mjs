import test from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import {
  callbackAllowance,
  createProjection,
  createTurnState,
  defaultSanitizeMemory,
  normalizeMode,
  projectionTextForScan,
  PROVIDER_CLUE_MARKER,
  PROVIDER_SOURCE,
} from '../src/services/projection.mjs';

const NOW = '2026-12-27T04:00:00.000Z';

function makeRecord(id, overrides = {}) {
  return {
    id,
    kind: 'semantic',
    entry: 'curiosity',
    domain: 'world',
    gist: '渡鸦能记住人脸，实验记录持续数年',
    herWords: '原来能记好几年，不过实验只有 12 只鸟',
    confidence: 0.5,
    importance: 0.5,
    storageStrength: 0.5,
    retrievalStrength: 1.0,
    state: 'provisional',
    validFrom: '2026-12-01T00:00:00.000Z',
    validTo: null,
    expiresAt: null,
    scope: 'owner:desk',
    curiosityState: 'fresh',
    lastTouchedAt: NOW,
    touchCount: 0,
    touchKinds: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function hit(record, matchedWhy = '命中线索词 「渡鸦」') {
  return { record, matchedWhy };
}

function makeQuestion(id, overrides = {}) {
  return {
    id,
    interestId: 'int_1',
    text: '渡鸦能记多久',
    herWords: '渡鸦能记多久',
    state: 'open',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

test('projection: clues carry id / source / uncertainty / short quote and the provider marker (not fish:cue)', () => {
  const projection = createProjection();
  const out = projection.project({
    hits: [hit(makeRecord('rec_1'))],
    mode: 'companion',
    turnId: 'turn-1',
    projection: { sections: [], context: [] },
    turnState: createTurnState('turn-1'),
  });

  assert.equal(out.ok, true);
  assert.equal(out.clues.length, 1);
  const clue = out.clues[0];
  assert.equal(clue.kind, 'record');
  assert.equal(clue.id, 'rec_1');
  assert.equal(clue.recordId, 'rec_1');
  assert.equal(clue.source.kind, 'MemoryRecord');
  assert.equal(clue.source.recordId, 'rec_1');
  assert.equal(clue.source.provider, PROVIDER_SOURCE);
  assert.equal(typeof clue.uncertainty, 'string');
  assert.ok(clue.uncertainty.length > 0);
  assert.ok(clue.quote.includes('原来能记好几年'));
  assert.ok(clue.text.includes('渡鸦'));
  assert.equal(typeof clue.matchedWhy, 'string');

  assert.ok(out.text.startsWith(PROVIDER_CLUE_MARKER));
  assert.ok(out.text.includes('rec_1'));
  assert.ok(out.text.includes('来源'));
  assert.ok(out.text.includes('不确定'));
  assert.ok(out.text.includes('原文短引'));
  assert.equal(out.text.includes('fish:cue'), false);
  assert.equal(out.text.includes('你应该'), false);
  assert.deepEqual(out.shownRecordIds, ['rec_1']);
  assert.deepEqual(out.state.shownRecordIds, ['rec_1']);
  assert.deepEqual(out.errors, []);
  assert.equal(out.state.turnId, 'turn-1');
  assert.equal(out.state.callbackUsed, 0);
});

test('projection: maxRecords and maxChars bound the output', () => {
  const hits = [hit(makeRecord('r1')), hit(makeRecord('r2')), hit(makeRecord('r3'))];
  const byCount = createProjection().project({ hits, turnId: 't1', maxRecords: 2 });
  assert.equal(byCount.clues.length, 2);
  assert.deepEqual(byCount.clues.map((clue) => clue.id), ['r1', 'r2']);
  assert.deepEqual(byCount.shownRecordIds, ['r1', 'r2']);

  const tiny = createProjection().project({ hits, turnId: 't2', maxChars: 60 });
  assert.ok(tiny.text.length <= 60);
  assert.equal(tiny.truncated, true);

  const medium = createProjection().project({ hits, turnId: 't3', maxChars: 300 });
  assert.ok(medium.text.length <= 300);
  assert.ok(medium.clues.length >= 1);
  assert.ok(medium.clues.length < 3, 'three full clues do not fit in 300 chars');
  assert.equal(medium.truncated, true);

  const zero = createProjection().project({ hits, turnId: 't4', maxChars: 0 });
  assert.equal(zero.text, '');
  assert.equal(zero.clues.length, 0);
});

test('projection: same-turn dedupe via turn state, new turn resets, input state is never mutated', () => {
  const projection = createProjection();
  const record = makeRecord('rec_dup');
  const state = createTurnState('turn-1');
  const snapshot = structuredClone(state);

  const first = projection.project({
    hits: [hit(record), hit(record)],
    turnId: 'turn-1',
    turnState: state,
  });
  assert.equal(first.clues.length, 1);
  assert.deepEqual(state, snapshot, 'turnState is not mutated in place');

  const second = projection.project({
    hits: [hit(record)],
    turnId: 'turn-1',
    turnState: first.state,
  });
  assert.equal(second.clues.length, 0);
  assert.equal(second.text, '');

  const nextTurn = projection.project({
    hits: [hit(record)],
    turnId: 'turn-2',
    turnState: first.state,
  });
  assert.equal(nextTurn.clues.length, 1);

  const scan = projectionTextForScan({
    sections: [{ name: 'x', text: '我们刚才提到 rec_a 了' }],
    context: [{ name: 'fish:cue', text: '别的线索' }],
  });
  assert.ok(scan.includes('rec_a'));

  const scanned = projection.project({
    hits: [hit(makeRecord('rec_a')), hit(makeRecord('rec_b'))],
    turnId: 'turn-1',
    turnState: createTurnState('turn-1'),
    projection: { sections: [{ name: 'x', text: '我们刚才提到 rec_a 了' }], context: [] },
  });
  assert.deepEqual(scanned.clues.map((clue) => clue.id), ['rec_b']);
});

test('projection: at most one OpenQuestion per turn; scans projection.sections/context and lastShownTurnId', () => {
  const projection = createProjection();
  const q1 = makeQuestion('q1');
  const q2 = makeQuestion('q2', { text: '蜜蜂怎么认路' });

  const out = projection.project({ questions: [q1, q2], turnId: 'qt1' });
  assert.equal(out.clues.length, 1);
  assert.equal(out.clues[0].kind, 'question');
  assert.equal(out.clues[0].questionId, 'q1');
  assert.equal(out.clues[0].source.kind, 'OpenQuestion');
  assert.ok(out.clues[0].uncertainty.includes('不是事实结论'));

  const again = projection.project({ questions: [q2], turnId: 'qt1', turnState: out.state });
  assert.equal(again.clues.length, 0, 'a turn already showing a question shows none');

  const inSections = projection.project({
    questions: [q1, q2],
    turnId: 'qt2',
    projection: { sections: [{ name: 'fish:wake-now', text: `这一阵你总回到「${q1.text}」` }], context: [] },
  });
  assert.deepEqual(inSections.clues.map((clue) => clue.id), ['q2']);

  const byId = projection.project({
    questions: [q1, q2],
    turnId: 'qt3',
    projection: { sections: [], context: [{ name: 'x', text: `上次的线索 ${q1.id}` }] },
  });
  assert.deepEqual(byId.clues.map((clue) => clue.id), ['q2']);

  const byLastShown = projection.project({
    questions: [{ ...q1, lastShownTurnId: 'qt4' }, q2],
    turnId: 'qt4',
  });
  assert.deepEqual(byLastShown.clues.map((clue) => clue.id), ['q2']);

  const onlyNonOpen = projection.project({
    questions: [{ ...q1, state: 'answered' }, { ...q2, state: 'parked' }, { ...q2, id: 'q3', state: 'in_check' }],
    turnId: 'qt5',
  });
  assert.equal(onlyNonOpen.clues.length, 0);

  const noQuestions = projection.project({ questions: [q1], turnId: 'qt6', maxQuestions: 0 });
  assert.equal(noQuestions.clues.length, 0);
});

test('projection: callback quota is task=0, mixed/companion=1 per turn; callbacks count as shown records', () => {
  assert.equal(callbackAllowance('task'), 0);
  assert.equal(callbackAllowance('mixed'), 1);
  assert.equal(callbackAllowance('companion'), 1);
  assert.equal(callbackAllowance('unknown'), 1);

  // raw callbacks need a caller-supplied recordFilter (fail-closed default).
  const projection = createProjection({ recordFilter: () => true });
  const callbacks = [hit(makeRecord('cb1')), hit(makeRecord('cb2')), hit(makeRecord('cb3'))];

  const task = projection.project({ mode: 'task', callbacks, turnId: 'cbt' });
  assert.equal(task.clues.length, 0);
  assert.equal(task.state.callbackUsed, 0);

  const mixed = projection.project({ mode: 'mixed', callbacks, turnId: 'cbm' });
  assert.equal(mixed.clues.length, 1);
  assert.equal(mixed.clues[0].kind, 'callback');
  assert.equal(mixed.state.callbackUsed, 1);
  assert.deepEqual(mixed.state.shownRecordIds, [mixed.clues[0].id]);

  const mixedAgain = projection.project({
    mode: 'mixed',
    callbacks,
    turnId: 'cbm',
    turnState: mixed.state,
  });
  assert.equal(mixedAgain.clues.length, 0);
  assert.equal(mixedAgain.state.callbackUsed, 1);

  // already-shown record is not repeated as a callback
  const rec = makeRecord('rec_same');
  const deduped = projection.project({
    mode: 'companion',
    hits: [hit(rec)],
    callbacks: [hit(rec)],
    turnId: 'cbs',
  });
  assert.equal(deduped.clues.length, 1);
  assert.equal(deduped.clues[0].kind, 'record');
  assert.equal(deduped.state.callbackUsed, 0);
});

test('projection: callbacks fail closed without recordFilter; basic state/paused hard filters apply', () => {
  const callbacks = [hit(makeRecord('cb_raw'))];
  const noFilter = createProjection().project({ mode: 'companion', callbacks, turnId: 'raw1' });
  assert.equal(noFilter.clues.length, 0, 'raw callbacks cannot bypass the hard filter');

  const filtered = createProjection({ recordFilter: () => true });
  assert.equal(filtered.project({ mode: 'companion', callbacks, turnId: 'raw2' }).clues.length, 1);
  assert.equal(
    filtered.project({ mode: 'companion', callbacks, turnId: 'raw3', maxRecords: 0 }).clues.length,
    0,
    'maxRecords bounds callback clues too',
  );

  const blocked = [
    hit(makeRecord('retracted', { state: 'retracted' })),
    hit(makeRecord('paused', { paused: true })),
    hit(makeRecord('other_scope', { scope: 'shared' })),
  ];
  const out = createProjection().project({ hits: blocked, turnId: 'raw4' });
  assert.equal(out.clues.length, 0);

  const denyAll = createProjection({ recordFilter: () => false }).project({
    hits: [hit(makeRecord('denied'))],
    turnId: 'raw5',
  });
  assert.equal(denyAll.clues.length, 0);
});

test('projection: id dedupe is token-bounded (rec_10 does not hide rec_1)', () => {
  const projection = createProjection();
  const out = projection.project({
    hits: [hit(makeRecord('rec_1')), hit(makeRecord('rec_10'))],
    turnId: 'idb1',
    projection: { sections: [{ name: 'x', text: '前面已经提过 rec_10 了' }], context: [] },
  });
  assert.deepEqual(out.clues.map((clue) => clue.id), ['rec_1']);

  const hidden = projection.project({
    hits: [hit(makeRecord('rec_1'))],
    turnId: 'idb2',
    projection: { sections: [{ name: 'x', text: '前面已经提过 rec_1 了' }], context: [] },
  });
  assert.equal(hidden.clues.length, 0);
});

test('projection: sanitizeMemory is used for every clue text; failures fall back to the built-in sanitizer', () => {
  let calls = 0;
  const projection = createProjection({
    sanitizeMemory: (text) => {
      calls += 1;
      return text.replaceAll('渡鸦', '〈鸟〉');
    },
  });
  const out = projection.project({
    hits: [hit(makeRecord('rec_1', { gist: '渡鸦能记住人脸', herWords: '渡鸦的记性' }))],
    turnId: 'st1',
  });
  assert.ok(calls >= 2);
  assert.ok(out.clues[0].text.includes('〈鸟〉'));
  assert.equal(out.clues[0].text.includes('渡鸦'), false);
  assert.equal(out.clues[0].quote.includes('渡鸦'), false);

  assert.equal(defaultSanitizeMemory(' 渡鸦\u0000能\n记住人脸 '), '渡鸦能 记住人脸');
  const fallback = createProjection().project({
    hits: [hit(makeRecord('rec_2', { gist: '渡鸦\u0000能\n记住人脸' }))],
    turnId: 'st2',
  });
  assert.equal(fallback.clues[0].text, '渡鸦能 记住人脸');

  const throwing = createProjection({
    sanitizeMemory: () => { throw new Error('fish sanitizer exploded'); },
  });
  const safe = throwing.project({ hits: [hit(makeRecord('rec_3'))], turnId: 'st3' });
  assert.equal(safe.ok, true);
  assert.ok(safe.text.includes('渡鸦'));

  const nonString = createProjection({ sanitizeMemory: () => undefined });
  assert.equal(nonString.project({ hits: [hit(makeRecord('rec_4'))], turnId: 'st4' }).clues.length, 1);
});

test('projection: empty / malformed input returns an empty success without throwing', () => {
  const projection = createProjection();
  const empty = projection.project();
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.clues, []);
  assert.equal(empty.text, '');
  assert.deepEqual(empty.shownRecordIds, []);
  assert.deepEqual(empty.shownQuestionIds, []);
  assert.equal(empty.state.callbackUsed, 0);

  const malformed = projection.project({
    hits: [null, 5, {}, { record: {} }],
    questions: [null, {}, { state: 'open' }],
    callbacks: [null],
    turnState: 'not-a-state',
  });
  assert.equal(malformed.ok, true);
  assert.deepEqual(malformed.clues, []);
  assert.equal(malformed.text, '');

  assert.equal(normalizeMode(''), 'mixed');
  assert.equal(normalizeMode('TASK'), 'task');
  assert.equal(normalizeMode('companion'), 'companion');

  const nullMode = projection.project({ mode: 'zzz', hits: [hit(makeRecord('rec_1'))], turnId: 'm1' });
  assert.equal(nullMode.mode, 'mixed');
});

test('acceptance: 50 projections expose clues but never change lastTouchedAt / touchCount / curiosityState (or any record row)', (t) => {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());

  const insert = (id, overrides = {}) => repo.insertRecord({
    id,
    kind: 'semantic',
    entry: 'curiosity',
    domain: 'world',
    gist: '渡鸦能记住人脸，实验记录持续数年',
    herWords: '原来能记好几年，不过实验只有 12 只鸟',
    confidence: 0.5,
    importance: 0.5,
    storageStrength: 0.5,
    retrievalStrength: 1.0,
    state: 'provisional',
    validFrom: '2026-12-01T00:00:00.000Z',
    scope: 'owner:desk',
    curiosityState: 'fresh',
    lastTouchedAt: NOW,
    touchCount: 0,
    touchKinds: [],
    policyVersion: 'test',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  });
  insert('rec_fresh');
  insert('rec_cooling', { curiosityState: 'cooling' });
  insert('rec_dormant', { curiosityState: 'dormant' });

  const before = structuredClone(repo.findRecords({}));
  const touchesBefore = repo.findTouches({}).length;
  const auditsBefore = repo.findAudits({}).length;
  const projection = createProjection({ sanitizeMemory: (text) => text });
  let shown = 0;

  for (let index = 0; index < 50; index += 1) {
    const records = repo.findRecords({});
    const hits = records.map((record) => ({
      record,
      matchedWhy: '命中线索词 「渡鸦」',
      dormant: record.curiosityState === 'dormant',
    }));
    const out = projection.project({
      hits,
      turnId: `turn-${index}`,
      turnState: createTurnState(`turn-${index}`),
      mode: ['companion', 'task', 'mixed'][index % 3],
      projection: { sections: [], context: [] },
    });
    assert.equal(out.ok, true);
    shown += out.clues.length;
    for (const clue of out.clues) {
      assert.equal(typeof clue.uncertainty, 'string');
      assert.equal(typeof clue.id, 'string');
    }
  }
  assert.ok(shown >= 50);
  assert.deepEqual(repo.findRecords({}), before);
  for (const old of before) {
    const now = repo.getRecord(old.id);
    assert.equal(now.lastTouchedAt, old.lastTouchedAt);
    assert.equal(now.touchCount, old.touchCount);
    assert.equal(now.curiosityState, old.curiosityState);
  }
  assert.equal(repo.findTouches({}).length, touchesBefore);
  assert.equal(repo.findAudits({}).length, auditsBefore);
});
