import { visibleText } from '../wasm/write-gates-wasm.mjs';

/**
 * True only when `value` is a string containing at least one visible code point.
 *
 * The Unicode non-visible classification (whitespace, format controls,
 * combining marks, controls, surrogates, private-use and unassigned code
 * points) is implemented by the Rust/WASM engine in src/wasm/ (built from
 * rust/associative-memory-core-gates); this module stays pure and I/O-free.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function hasVisibleText(value) {
  return visibleText(value);
}
