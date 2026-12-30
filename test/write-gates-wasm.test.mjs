import test from 'node:test';
import assert from 'node:assert/strict';

import { hasVisibleText } from '../src/index.mjs';
import {
  gateAnchorCode,
  gateCuriosityCode,
  visibleText,
  wasmEngineInfo,
} from '../src/wasm/write-gates-wasm.mjs';

// Independent JS reference for the original core/text.mjs contract.
const NON_VISIBLE_CHAR = /[\s\p{Cf}\p{M}\p{Cc}\p{Cs}\p{Cn}\p{Co}]/u;
function referenceVisible(value) {
  if (typeof value !== 'string') return false;
  for (const ch of value) {
    if (!NON_VISIBLE_CHAR.test(ch)) return true;
  }
  return false;
}

test('write-gates WASM: embedded engine exports the expected ABI', () => {
  const info = wasmEngineInfo();
  assert.ok(info.bytes > 0);
  for (const name of ['memory', 'alloc', 'dealloc', 'visible_text', 'gate_curiosity', 'gate_anchor']) {
    assert.ok(info.exports.includes(name), `missing export ${name}`);
  }
});

test('write-gates WASM: visibleText matches the JS Unicode reference on edge corpus', () => {
  const corpus = [
    '', ' ', '\t\n\r', '\u00A0', '\u200B', '\uFEFF', '\u200D', '\u0301',
    '\u2028', '\u2029', '\u0085', 'a', '渡鸦', '渡\u200B鸦', 'a\u0301',
    '😀', '\uE000', '\u0378', '\uD800', '\uDC00', 'x\uD800', '\uD800x',
    'ok\uD800', '\uD800\uD800', '👨‍👩‍👧‍👦', ' \u200B\t\u0301 ',
  ];
  for (const value of corpus) {
    assert.equal(visibleText(value), referenceVisible(value), `visibleText mismatch for ${JSON.stringify(value)}`);
    assert.equal(hasVisibleText(value), referenceVisible(value), `hasVisibleText mismatch for ${JSON.stringify(value)}`);
  }
  for (const value of [undefined, null, 0, 1, true, false, {}, [], Symbol('s')]) {
    assert.equal(visibleText(value), false);
    assert.equal(hasVisibleText(value), false);
  }
  // Long visible text with zero-width chars remains visible.
  assert.equal(visibleText(`${'\u200B'.repeat(200)}渡${'\u200B'.repeat(200)}`), true);
  assert.equal(visibleText('\u200B'.repeat(2000)), false);
});

test('write-gates WASM: gate codes match the original rule precedence', () => {
  assert.equal(gateCuriosityCode(true, '渡鸦'), 0);
  assert.equal(gateCuriosityCode(true, '\u200B'), 2);
  assert.equal(gateCuriosityCode('true', '渡鸦'), 1);
  assert.equal(gateCuriosityCode(true, 42), 2);
  assert.equal(gateCuriosityCode(true, undefined), 2);

  const base = {
    kindCode: 1, sourceIsString: true, sourceRef: 'owner:1', ownerConfirmed: true,
    reviewValid: true, reviewMs: 2000, nowMs: 1000,
  };
  assert.equal(gateAnchorCode(base), 0);
  assert.equal(gateAnchorCode({ ...base, kindCode: -1 }), 1);
  assert.equal(gateAnchorCode({ ...base, sourceIsString: false }), 2);
  assert.equal(gateAnchorCode({ ...base, sourceRef: '\u200B' }), 2);
  assert.equal(gateAnchorCode({ ...base, ownerConfirmed: false }), 3);
  assert.equal(gateAnchorCode({ ...base, reviewValid: false }), 4);
  assert.equal(gateAnchorCode({ ...base, reviewMs: 1000 }), 5);
  assert.equal(gateAnchorCode({ ...base, reviewMs: 999.5 }), 5);
});
