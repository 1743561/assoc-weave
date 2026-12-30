import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ENCOUNTER_CODES,
  ENCOUNTER_TTL_MS,
  HOUR_MS,
  MemoryRuleError,
  createEncounter,
  isExpired,
  sparkEncounter,
} from '../src/index.mjs';

const NOW = '2026-12-27T10:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const TTL = NOW_MS + ENCOUNTER_TTL_MS;
const TTL_ISO = new Date(TTL).toISOString();
const OCCURRED = '2026-12-27T09:00:00.000Z';
const ZERO_NOVELTY = Object.freeze({
  unfamiliarity: 0,
  surprise: 0,
  partialFamiliarity: 0,
  learnability: 0,
  cost: 0,
});

function encounterInput(overrides = {}) {
  return {
    id: 'enc-1',
    now: NOW,
    occurredAt: OCCURRED,
    sourceKind: 'world_look',
    sourceRef: 'world:look:17',
    observedCue: '窗台上停着一只没见过的虫',
    contextSnippet: '窗台上有只甲壳发绿的小虫，一动不动。',
    entityKeys: ['小虫', '窗台'],
    noveltySignal: { unfamiliarity: 0.9, surprise: 0.6 },
    ...overrides,
  };
}

function makeEncounter(overrides = {}) {
  return createEncounter(encounterInput(overrides));
}

// ---------------------------------------------------------------------------
// createEncounter
// ---------------------------------------------------------------------------

test('createEncounter: noticed + 24h TTL from provider now, with all fields copied', () => {
  const input = encounterInput();
  const encounter = createEncounter(input);

  assert.equal(encounter.id, 'enc-1');
  assert.equal(encounter.sourceKind, 'world_look');
  assert.equal(encounter.sourceRef, 'world:look:17');
  assert.equal(encounter.observedCue, '窗台上停着一只没见过的虫');
  assert.equal(encounter.contextSnippet, input.contextSnippet);
  assert.deepEqual(encounter.entityKeys, ['小虫', '窗台']);
  assert.deepEqual(encounter.noveltySignal, {
    ...ZERO_NOVELTY,
    unfamiliarity: 0.9,
    surprise: 0.6,
  });
  assert.equal(encounter.occurredAt, OCCURRED);
  assert.equal(encounter.state, 'noticed');
  assert.equal(encounter.ttlAt, TTL_ISO);
  assert.equal(encounter.createdAt, NOW);
  assert.equal(encounter.updatedAt, NOW);
  assert.equal(ENCOUNTER_TTL_MS, 24 * HOUR_MS);

  // No hidden fields: an Encounter only, no MemoryRecord / question side product.
  assert.deepEqual(
    Object.keys(encounter).sort(),
    [
      'contextSnippet',
      'createdAt',
      'entityKeys',
      'id',
      'noveltySignal',
      'observedCue',
      'occurredAt',
      'sourceKind',
      'sourceRef',
      'state',
      'ttlAt',
      'updatedAt',
    ],
  );

  // input arrays / signals are copied, not aliased.
  assert.notStrictEqual(encounter.entityKeys, input.entityKeys);
  assert.notStrictEqual(encounter.noveltySignal, input.noveltySignal);
});

test('createEncounter: optional fields get safe defaults and occurredAt defaults to now', () => {
  const encounter = createEncounter({
    id: 'enc-2',
    now: NOW,
    sourceKind: 'read_snippet',
    sourceRef: 'read:9',
    observedCue: '一句话里出现了没听过的词',
  });
  assert.equal(encounter.occurredAt, NOW);
  assert.equal(encounter.contextSnippet, null);
  assert.deepEqual(encounter.entityKeys, []);
  assert.deepEqual(encounter.noveltySignal, ZERO_NOVELTY);
  assert.equal(encounter.state, 'noticed');
  assert.equal(encounter.ttlAt, TTL_ISO);
});

test('createEncounter: TTL is based on now, never on occurredAt', () => {
  const encounter = makeEncounter({ occurredAt: '2026-12-27T00:00:00.000Z' });
  assert.equal(encounter.occurredAt, '2026-12-27T00:00:00.000Z');
  assert.equal(encounter.ttlAt, TTL_ISO);
  assert.equal(encounter.createdAt, NOW);
});

test('createEncounter: every declared sourceKind is accepted', () => {
  for (const sourceKind of [
    'world_look',
    'ambient_event',
    'conversation_mention',
    'tool_output',
    'read_snippet',
  ]) {
    assert.equal(makeEncounter({ sourceKind }).sourceKind, sourceKind);
  }
});

test('createEncounter: missing required fields throw MemoryRuleError(INVALID)', () => {
  for (const field of ['id', 'now', 'sourceKind', 'sourceRef', 'observedCue']) {
    const input = encounterInput();
    delete input[field];
    assert.throws(
      () => createEncounter(input),
      (error) => error instanceof MemoryRuleError && error.code === 'INVALID',
      `missing ${field} must be rejected`,
    );
  }
});

test('createEncounter: blank id/sourceRef/observedCue and unknown sourceKind are rejected', () => {
  for (const [field, value] of [
    ['id', '   '],
    ['id', '\u200B'],
    ['sourceRef', '   '],
    ['sourceRef', '\uFEFF'],
    ['observedCue', '\n\t'],
    ['observedCue', '\u200B\uFEFF'],
    ['entityKeys', ['ok', '\u200B']],
    ['sourceRef', 42],
    ['observedCue', null],
    ['sourceKind', 'dream'],
    ['sourceKind', 'world-look'],
    ['sourceKind', undefined],
    ['now', 'yesterday'],
  ]) {
    assert.throws(
      () => createEncounter(encounterInput({ [field]: value })),
      (error) => error instanceof MemoryRuleError && error.code === 'INVALID',
      `${field}=${JSON.stringify(value)} must be rejected`,
    );
  }
});

test('createEncounter: optional field types are validated', () => {
  for (const overrides of [
    { entityKeys: 'not-an-array' },
    { entityKeys: ['ok', ''] },
    { contextSnippet: 42 },
    { noveltySignal: [] },
    { noveltySignal: 'surprising' },
    { occurredAt: 'yesterday' },
  ]) {
    assert.throws(
      () => createEncounter(encounterInput(overrides)),
      (error) => error instanceof MemoryRuleError && error.code === 'INVALID',
      JSON.stringify(overrides),
    );
  }
});

test('createEncounter: noveltySignal is a validated plain object with all-zero design defaults', () => {
  const full = {
    unfamiliarity: 1,
    surprise: 0,
    partialFamiliarity: 0.25,
    learnability: 0.5,
    cost: 0.75,
  };
  assert.deepEqual(makeEncounter({ noveltySignal: full }).noveltySignal, full);
  assert.deepEqual(
    makeEncounter({ noveltySignal: { surprise: 0.4 } }).noveltySignal,
    { ...ZERO_NOVELTY, surprise: 0.4 },
  );
  assert.deepEqual(makeEncounter({ noveltySignal: null }).noveltySignal, ZERO_NOVELTY);
  assert.deepEqual(makeEncounter({ noveltySignal: undefined }).noveltySignal, ZERO_NOVELTY);

  // A null-prototype plain object is accepted; missing fields are zero-filled.
  const nullPrototype = Object.assign(Object.create(null), { unfamiliarity: 0.2 });
  assert.deepEqual(
    makeEncounter({ noveltySignal: nullPrototype }).noveltySignal,
    { ...ZERO_NOVELTY, unfamiliarity: 0.2 },
  );

  for (const bad of [
    { unfamiliarity: -0.01 },
    { surprise: 1.01 },
    { partialFamiliarity: '0.5' },
    { learnability: NaN },
    { cost: undefined },
    { extra: 0.5 },
    new Date(0),
    new Map(),
    new Number(1),
    Object.assign(Object.create({ inherited: 1 }), { unfamiliarity: 0.5 }),
  ]) {
    assert.throws(
      () => makeEncounter({ noveltySignal: bad }),
      (error) => error instanceof MemoryRuleError && error.code === 'INVALID',
      `noveltySignal ${Object.prototype.toString.call(bad)} must be rejected`,
    );
  }
});

test('createEncounter: noveltySignal output is an independent copy of the input object', () => {
  const inputSignal = { unfamiliarity: 0.5 };
  const encounter = makeEncounter({ noveltySignal: inputSignal });
  assert.notStrictEqual(encounter.noveltySignal, inputSignal);
  inputSignal.unfamiliarity = 0.9;
  assert.equal(encounter.noveltySignal.unfamiliarity, 0.5);
  encounter.noveltySignal.surprise = 1;
  assert.equal(inputSignal.surprise, undefined);
});

test('createEncounter: repeated calls are independent and never mutate their input', () => {
  const input = encounterInput();
  const snapshot = structuredClone(input);
  const first = createEncounter(input);
  const second = createEncounter(input);
  assert.notStrictEqual(first, second);
  assert.deepEqual(input, snapshot);
  first.entityKeys.push('mutated');
  assert.deepEqual(second.entityKeys, ['小虫', '窗台']);
});

// ---------------------------------------------------------------------------
// isExpired
// ---------------------------------------------------------------------------

test('isExpired: false before ttlAt, true exactly at and after ttlAt', () => {
  const encounter = makeEncounter();
  assert.equal(isExpired(encounter, NOW), false);
  assert.equal(isExpired(encounter, new Date(TTL - 1).toISOString()), false);
  assert.equal(isExpired(encounter, TTL_ISO), true);
  assert.equal(isExpired(encounter, new Date(TTL + 1).toISOString()), true);
  assert.equal(isExpired(encounter, new Date(TTL + 40 * HOUR_MS).toISOString()), true);
});

test('isExpired: throws INVALID for malformed now or ttlAt', () => {
  const encounter = makeEncounter();
  assert.throws(
    () => isExpired(encounter, 'not-a-time'),
    (error) => error instanceof MemoryRuleError && error.code === 'INVALID',
  );
  assert.throws(
    () => isExpired({ ttlAt: 'not-a-time' }, NOW),
    (error) => error instanceof MemoryRuleError && error.code === 'INVALID',
  );
});

// ---------------------------------------------------------------------------
// sparkEncounter
// ---------------------------------------------------------------------------

test('sparkEncounter: a valid spark returns an encounter-origin open question and a sparked copy', () => {
  const encounter = makeEncounter();
  const snapshot = structuredClone(encounter);
  const result = sparkEncounter(encounter, {
    curious: true,
    herWords: '这什么虫？我想知道它是什么。',
    now: NOW,
    questionId: 'q-1',
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.question, {
    id: 'q-1',
    origin: 'encounter',
    originEncounterId: 'enc-1',
    herWords: '这什么虫？我想知道它是什么。',
    state: 'open',
  });
  assert.equal(result.encounter.state, 'sparked');
  assert.deepEqual({ ...result.encounter, state: encounter.state }, {
    ...encounter,
    updatedAt: result.encounter.updatedAt,
  });
  assert.equal(result.encounter.id, 'enc-1');
  assert.equal(result.encounter.ttlAt, encounter.ttlAt);
  assert.equal(result.encounter.observedCue, encounter.observedCue);
  assert.equal(result.encounter.updatedAt, NOW);

  assert.deepEqual(encounter, snapshot, 'the source Encounter must not be mutated');
  assert.deepEqual(Object.keys(result).sort(), ['encounter', 'ok', 'question']);
  assert.equal(Object.hasOwn(result, 'record'), false, 'spark must not auto-write a MemoryRecord');
});

test('sparkEncounter: herWords is kept verbatim (only trim is used for the non-empty test)', () => {
  const result = sparkEncounter(makeEncounter(), {
    curious: true,
    herWords: '  这什么虫？  ',
    now: NOW,
    questionId: 'q-1',
  });
  assert.equal(result.ok, true);
  assert.equal(result.question.herWords, '  这什么虫？  ');
});

test('sparkEncounter: curious !== true does not spark and returns the encounter as ignored', () => {
  for (const curious of [false, undefined, null, 'true', 1]) {
    const encounter = makeEncounter();
    const snapshot = structuredClone(encounter);
    const result = sparkEncounter(encounter, {
      curious,
      herWords: '我想知道',
      now: NOW,
      questionId: 'q-1',
    });
    assert.equal(result.ok, false, String(curious));
    assert.equal(result.code, ENCOUNTER_CODES.NOT_CURIOUS);
    assert.equal(result.encounter.state, 'ignored');
    assert.equal(result.encounter.updatedAt, NOW);
    assert.equal(Object.hasOwn(result, 'question'), false);
    assert.deepEqual(encounter, snapshot, 'input Encounter must not be mutated');
  }
});

test('sparkEncounter: blank or missing herWords does not spark and returns the encounter as ignored', () => {
  for (const herWords of [
    undefined,
    null,
    '',
    '   ',
    '\n\t',
    '\u200B',
    '\uFEFF',
    '\u0301',
    42,
  ]) {
    const result = sparkEncounter(makeEncounter(), {
      curious: true,
      herWords,
      now: NOW,
      questionId: 'q-1',
    });
    assert.equal(result.ok, false, JSON.stringify(herWords));
    assert.equal(result.code, ENCOUNTER_CODES.NO_HER_WORDS);
    assert.equal(result.encounter.state, 'ignored');
    assert.equal(Object.hasOwn(result, 'question'), false);
  }
});

test('sparkEncounter: an expired encounter cannot spark (even with curious + herWords)', () => {
  const encounter = makeEncounter();
  const result = sparkEncounter(encounter, {
    curious: true,
    herWords: '我想知道',
    now: TTL_ISO,
    questionId: 'q-1',
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, ENCOUNTER_CODES.EXPIRED);
  assert.equal(result.encounter.state, 'expired');
  assert.equal(result.encounter.updatedAt, TTL_ISO);
  assert.equal(Object.hasOwn(result, 'question'), false);
  assert.equal(encounter.state, 'noticed', 'input must still be untouched');
  assert.equal(encounter.updatedAt, NOW);
});

test('sparkEncounter: 1ms before the TTL still sparks', () => {
  const result = sparkEncounter(makeEncounter(), {
    curious: true,
    herWords: '我想知道',
    now: new Date(TTL - 1).toISOString(),
    questionId: 'q-1',
  });
  assert.equal(result.ok, true);
  assert.equal(result.encounter.state, 'sparked');
});

test('sparkEncounter: only state=noticed can spark; sparked/ignored/expired are rejected', () => {
  for (const state of ['sparked', 'ignored', 'expired']) {
    const encounter = { ...makeEncounter(), state };
    const result = sparkEncounter(encounter, {
      curious: true,
      herWords: '我想知道',
      now: NOW,
      questionId: 'q-1',
    });
    assert.equal(result.ok, false, state);
    assert.equal(result.code, ENCOUNTER_CODES.NOT_NOTICED);
    assert.equal(result.encounter.state, state);
    assert.equal(Object.hasOwn(result, 'question'), false);
  }
});

test('sparkEncounter: a sparked encounter cannot be sparked a second time', () => {
  const first = sparkEncounter(makeEncounter(), {
    curious: true,
    herWords: '我想知道',
    now: NOW,
    questionId: 'q-1',
  });
  const second = sparkEncounter(first.encounter, {
    curious: true,
    herWords: '我还想知道',
    now: NOW,
    questionId: 'q-2',
  });
  assert.equal(second.ok, false);
  assert.equal(second.code, ENCOUNTER_CODES.NOT_NOTICED);
  assert.equal(second.encounter.state, 'sparked');
});

test('sparkEncounter: an ignored encounter is terminal; later curiosity cannot revive it', () => {
  const ignored = sparkEncounter(makeEncounter(), {
    curious: false,
    herWords: '',
    now: NOW,
    questionId: 'q-1',
  });
  assert.equal(ignored.encounter.state, 'ignored');
  const retry = sparkEncounter(ignored.encounter, {
    curious: true,
    herWords: '现在想知道',
    now: NOW,
    questionId: 'q-2',
  });
  assert.equal(retry.ok, false);
  assert.equal(retry.code, ENCOUNTER_CODES.NOT_NOTICED);
  assert.equal(retry.encounter.state, 'ignored');
});

test('sparkEncounter: a missing questionId is rejected without changing the encounter', () => {
  for (const questionId of [undefined, null, '', '   ', '\u200B', 42]) {
    const encounter = makeEncounter();
    const result = sparkEncounter(encounter, {
      curious: true,
      herWords: '我想知道',
      now: NOW,
      questionId,
    });
    assert.equal(result.ok, false, JSON.stringify(questionId));
    assert.equal(result.code, ENCOUNTER_CODES.QUESTION_ID_REQUIRED);
    assert.equal(result.encounter.state, 'noticed');
    assert.equal(result.encounter.updatedAt, encounter.updatedAt);
  }
});

test('sparkEncounter: expired wins over the curiosity check and no spark is possible', () => {
  const result = sparkEncounter(makeEncounter(), {
    curious: false,
    herWords: '',
    now: new Date(TTL + 1).toISOString(),
    questionId: 'q-1',
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, ENCOUNTER_CODES.EXPIRED);
  assert.equal(result.encounter.state, 'expired');
});

test('sparkEncounter: never mutates a frozen encounter (pure, no write side effect)', () => {
  const encounter = makeEncounter();
  Object.freeze(encounter.entityKeys);
  Object.freeze(encounter.noveltySignal);
  Object.freeze(encounter);

  assert.doesNotThrow(() =>
    sparkEncounter(encounter, {
      curious: true,
      herWords: '我想知道',
      now: NOW,
      questionId: 'q-1',
    }),
  );
  assert.doesNotThrow(() => sparkEncounter(encounter, { curious: false, now: NOW }));
  assert.equal(encounter.state, 'noticed');
});

test('sparkEncounter: returned encounters copy entityKeys and noveltySignal (no alias to input)', () => {
  const encounter = makeEncounter();

  const ignored = sparkEncounter(encounter, {
    curious: false,
    herWords: '',
    now: NOW,
    questionId: 'q-1',
  });
  assert.equal(ignored.ok, false);
  assert.notStrictEqual(ignored.encounter.entityKeys, encounter.entityKeys);
  assert.notStrictEqual(ignored.encounter.noveltySignal, encounter.noveltySignal);
  ignored.encounter.entityKeys.push('mutated');
  ignored.encounter.noveltySignal.surprise = 1;
  assert.deepEqual(encounter.entityKeys, ['小虫', '窗台']);
  assert.equal(encounter.noveltySignal.surprise, 0.6);

  const sparked = sparkEncounter(encounter, {
    curious: true,
    herWords: '我想知道',
    now: NOW,
    questionId: 'q-1',
  });
  assert.equal(sparked.ok, true);
  assert.notStrictEqual(sparked.encounter.entityKeys, encounter.entityKeys);
  assert.notStrictEqual(sparked.encounter.noveltySignal, encounter.noveltySignal);
  sparked.encounter.entityKeys.push('mutated-again');
  assert.deepEqual(encounter.entityKeys, ['小虫', '窗台']);
});
