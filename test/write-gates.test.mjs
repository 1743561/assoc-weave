import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ANCHOR_GATE_CODES,
  CURIOSITY_GATE_CODES,
  MemoryRuleError,
  WRITE_GATE_CODES,
  evaluateWriteGate,
  gateAnchor,
  gateCuriosity,
} from '../src/index.mjs';

const NOW = '2026-12-27T00:00:00.000Z';
const FUTURE = '2027-01-01T00:00:00.000Z';
const PAST = '2026-12-26T00:00:00.000Z';

function anchorInput(overrides = {}) {
  return {
    anchorKind: 'preference',
    anchorSourceRef: 'owner-message:42',
    ownerConfirmed: true,
    reviewAt: FUTURE,
    now: NOW,
    ...overrides,
  };
}

test('gateCuriosity passes only curious === true with non-blank herWords', () => {
  assert.deepEqual(gateCuriosity({ curious: true, herWords: '渡鸦能记多久' }), { ok: true });
  // herWords is checked after trim but stored verbatim by the caller.
  assert.deepEqual(gateCuriosity({ curious: true, herWords: '  渡鸦能记多久？ \n' }), { ok: true });
  // Zero-width characters inside otherwise visible text do not make it blank.
  assert.deepEqual(gateCuriosity({ curious: true, herWords: '渡\u200B鸦' }), { ok: true });
});

test('gateCuriosity rejects curious !== true without type coercion', () => {
  for (const curious of [false, undefined, null, 'true', 1, 0, {}, []]) {
    assert.deepEqual(
      gateCuriosity({ curious, herWords: '我确实想知道' }),
      { ok: false, code: CURIOSITY_GATE_CODES.NOT_CURIOUS },
      `curious=${JSON.stringify(curious)} must not pass`,
    );
  }
});

test('gateCuriosity rejects missing, blank or non-string herWords', () => {
  for (const herWords of [
    undefined,
    null,
    '',
    '   ',
    '\n\t ',
    '\u200B',
    '\uFEFF',
    '\u200D',
    '\u0301',
    '\u00A0',
    42,
    {},
    [],
  ]) {
    assert.deepEqual(
      gateCuriosity({ curious: true, herWords }),
      { ok: false, code: CURIOSITY_GATE_CODES.NO_HER_WORDS },
      `herWords=${JSON.stringify(herWords)} must not pass`,
    );
  }
  assert.deepEqual(
    gateCuriosity({ curious: true }),
    { ok: false, code: CURIOSITY_GATE_CODES.NO_HER_WORDS },
  );
});

test('gateCuriosity does not throw on a missing request body', () => {
  assert.deepEqual(gateCuriosity(null), { ok: false, code: CURIOSITY_GATE_CODES.NOT_CURIOUS });
  assert.deepEqual(gateCuriosity(undefined), { ok: false, code: CURIOSITY_GATE_CODES.NOT_CURIOUS });
});

test('gateAnchor passes a complete anchor without any curiosity field', () => {
  assert.deepEqual(gateAnchor(anchorInput()), { ok: true });
  assert.deepEqual(gateAnchor(anchorInput({ curious: false })), { ok: true });
  assert.deepEqual(gateAnchor(anchorInput({ curious: 'true' })), { ok: true });
});

test('gateAnchor accepts every declared anchorKind', () => {
  for (const anchorKind of [
    'owner_directive',
    'owner_confirm',
    'commitment',
    'safety',
    'key_date',
    'preference',
  ]) {
    assert.deepEqual(gateAnchor(anchorInput({ anchorKind })), { ok: true }, anchorKind);
  }
});

test('gateAnchor rejects a missing or unknown anchorKind', () => {
  for (const anchorKind of [undefined, null, '', 'birthday', 'preference ', 'SAFETY']) {
    assert.deepEqual(
      gateAnchor(anchorInput({ anchorKind })),
      { ok: false, code: ANCHOR_GATE_CODES.INVALID_ANCHOR_KIND },
      String(anchorKind),
    );
  }
});

test('gateAnchor rejects a missing, blank or non-string anchorSourceRef', () => {
  for (const anchorSourceRef of [undefined, null, '', '   ', '\u200B', '\uFEFF', '\u0301', 7, {}]) {
    assert.deepEqual(
      gateAnchor(anchorInput({ anchorSourceRef })),
      { ok: false, code: ANCHOR_GATE_CODES.ANCHOR_SOURCE_REQUIRED },
      String(anchorSourceRef),
    );
  }
});

test('gateAnchor requires ownerConfirmed === true (strict)', () => {
  for (const ownerConfirmed of [false, undefined, null, 'true', 1]) {
    assert.deepEqual(
      gateAnchor(anchorInput({ ownerConfirmed })),
      { ok: false, code: ANCHOR_GATE_CODES.OWNER_CONFIRMATION_REQUIRED },
      String(ownerConfirmed),
    );
  }
});

test('gateAnchor rejects missing or unparseable reviewAt', () => {
  for (const reviewAt of [undefined, null, '', 'tomorrow', '2026-02-30T00:00:00.000Z', {}, []]) {
    assert.deepEqual(
      gateAnchor(anchorInput({ reviewAt })),
      { ok: false, code: ANCHOR_GATE_CODES.INVALID_REVIEW_AT },
      String(reviewAt),
    );
  }
});

test('gateAnchor requires reviewAt to be strictly in the future', () => {
  for (const reviewAt of [PAST, NOW]) {
    assert.deepEqual(
      gateAnchor(anchorInput({ reviewAt })),
      { ok: false, code: ANCHOR_GATE_CODES.REVIEW_AT_NOT_FUTURE },
      reviewAt,
    );
  }
});

test('gateAnchor throws INVALID when provider now is missing or malformed', () => {
  for (const now of [undefined, 'not-a-time']) {
    assert.throws(
      () => gateAnchor(anchorInput({ now })),
      (error) => error instanceof MemoryRuleError && error.code === 'INVALID',
    );
  }
});

test('evaluateWriteGate routes curiosity exactly like gateCuriosity', () => {
  assert.deepEqual(
    evaluateWriteGate({ entry: 'curiosity', curious: true, herWords: '想知道' }),
    { ok: true },
  );
  assert.deepEqual(
    evaluateWriteGate({ entry: 'curiosity', curious: false, herWords: '想知道' }, { now: NOW }),
    { ok: false, code: CURIOSITY_GATE_CODES.NOT_CURIOUS },
  );
  assert.deepEqual(
    evaluateWriteGate({ entry: 'curiosity', curious: true, herWords: '   ' }, { now: NOW }),
    { ok: false, code: CURIOSITY_GATE_CODES.NO_HER_WORDS },
  );
});

test('anchor fields cannot rescue a failed curiosity write', () => {
  const block = {
    anchorKind: 'preference',
    anchorSourceRef: 'owner-message:42',
    ownerConfirmed: true,
    reviewAt: FUTURE,
  };
  assert.deepEqual(
    evaluateWriteGate(
      { entry: 'curiosity', curious: false, herWords: '想知道', ...block },
      { now: NOW },
    ),
    { ok: false, code: CURIOSITY_GATE_CODES.NOT_CURIOUS },
  );
  assert.deepEqual(
    evaluateWriteGate(
      { entry: 'curiosity', curious: true, herWords: '  ', ...block },
      { now: NOW },
    ),
    { ok: false, code: CURIOSITY_GATE_CODES.NO_HER_WORDS },
  );
});

test('evaluateWriteGate routes anchor without requiring curiosity', () => {
  const request = {
    entry: 'anchor',
    anchorKind: 'safety',
    anchorSourceRef: 'owner-message:7',
    ownerConfirmed: true,
    reviewAt: FUTURE,
  };
  assert.deepEqual(evaluateWriteGate(request, { now: NOW }), { ok: true });
  assert.deepEqual(
    evaluateWriteGate({ ...request, curious: false, herWords: '' }, { now: NOW }),
    { ok: true },
  );
});

test('curiosity fields cannot bypass missing anchor confirmations or reviewAt', () => {
  const base = {
    entry: 'anchor',
    anchorKind: 'safety',
    anchorSourceRef: 'owner-message:7',
    ownerConfirmed: true,
    reviewAt: FUTURE,
    curious: true,
    herWords: '我很想知道',
  };
  assert.deepEqual(
    evaluateWriteGate({ ...base, ownerConfirmed: false }, { now: NOW }),
    { ok: false, code: ANCHOR_GATE_CODES.OWNER_CONFIRMATION_REQUIRED },
  );
  assert.deepEqual(
    evaluateWriteGate({ ...base, reviewAt: PAST }, { now: NOW }),
    { ok: false, code: ANCHOR_GATE_CODES.REVIEW_AT_NOT_FUTURE },
  );
  assert.deepEqual(
    evaluateWriteGate({ ...base, reviewAt: undefined }, { now: NOW }),
    { ok: false, code: ANCHOR_GATE_CODES.INVALID_REVIEW_AT },
  );
});

test('evaluateWriteGate rejects missing or unknown entry values', () => {
  for (const entry of [undefined, null, '', 'Curiosity', 'anchor ', 'other', 1]) {
    assert.deepEqual(
      evaluateWriteGate(
        { entry, curious: true, herWords: '想知道', anchorSourceRef: 'x' },
        { now: NOW },
      ),
      { ok: false, code: WRITE_GATE_CODES.UNKNOWN_ENTRY },
      String(entry),
    );
  }
});

test('evaluateWriteGate rejects non-object request bodies as INVALID_REQUEST', () => {
  for (const request of [null, undefined, [], 'curiosity', 42]) {
    assert.deepEqual(evaluateWriteGate(request, { now: NOW }), {
      ok: false,
      code: WRITE_GATE_CODES.INVALID_REQUEST,
    });
  }
});

test('evaluateWriteGate needs provider now on the anchor route', () => {
  const request = {
    entry: 'anchor',
    anchorKind: 'key_date',
    anchorSourceRef: 'owner-message:9',
    ownerConfirmed: true,
    reviewAt: FUTURE,
  };
  assert.throws(
    () => evaluateWriteGate(request),
    (error) => error instanceof MemoryRuleError && error.code === 'INVALID',
  );
});
