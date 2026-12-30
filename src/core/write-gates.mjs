import { ANCHOR_KINDS, ENTRY } from './constants.mjs';
import { MemoryRuleError } from './errors.mjs';
import { toEpochMs } from './time.mjs';
import { gateAnchorCode, gateCuriosityCode } from '../wasm/write-gates-wasm.mjs';

/**
 * Rejection codes returned (never thrown) by the curiosity gate.
 * 设计 v1.1 §2 I1 / §4.3: both conditions are required, no coercion.
 */
export const CURIOSITY_GATE_CODES = Object.freeze({
  NOT_CURIOUS: 'NOT_CURIOUS',
  NO_HER_WORDS: 'NO_HER_WORDS',
});

/** Rejection codes of the separate anchor gate (设计 v1.1 §2 A1 / §4.7). */
export const ANCHOR_GATE_CODES = Object.freeze({
  INVALID_ANCHOR_KIND: 'INVALID_ANCHOR_KIND',
  ANCHOR_SOURCE_REQUIRED: 'ANCHOR_SOURCE_REQUIRED',
  OWNER_CONFIRMATION_REQUIRED: 'OWNER_CONFIRMATION_REQUIRED',
  INVALID_REVIEW_AT: 'INVALID_REVIEW_AT',
  REVIEW_AT_NOT_FUTURE: 'REVIEW_AT_NOT_FUTURE',
});

/** Rejection codes of the `entry` router. */
export const WRITE_GATE_CODES = Object.freeze({
  UNKNOWN_ENTRY: 'UNKNOWN_ENTRY',
  INVALID_REQUEST: 'INVALID_REQUEST',
});

function fail(code) {
  return { ok: false, code };
}

/**
 * Curiosity entry gate.
 *
 * Passes only when `curious === true` (strict boolean true; the string
 * "true" and 1 do not pass) and `herWords` contains at least one visible
 * character (whitespace, zero-width/format characters and lone combining
 * marks do not count). Never throws for a normal rejection.
 *
 * Decision logic is executed by the Rust/WASM engine (src/wasm/write-gates-wasm.mjs).
 *
 * @param {{ curious?: unknown, herWords?: unknown } | null | undefined} request
 * @returns {{ ok: true } | { ok: false, code: string }}
 */
export function gateCuriosity(request) {
  const code = gateCuriosityCode(request?.curious, request?.herWords);
  if (code === 0) return { ok: true };
  if (code === 1) return fail(CURIOSITY_GATE_CODES.NOT_CURIOUS);
  return fail(CURIOSITY_GATE_CODES.NO_HER_WORDS);
}

/**
 * Anchor entry gate. Curiosity is not part of this gate at all.
 *
 * Required: a known `anchorKind`, visible `anchorSourceRef`,
 * `ownerConfirmed === true`, and a valid `reviewAt` strictly after `now`.
 * Invalid/missing `now` is a programmer error and throws MemoryRuleError.
 *
 * Gate decision logic is executed by the Rust/WASM engine; provider-time
 * parsing (now / reviewAt) remains here so the error contract is unchanged.
 *
 * @param {{
 *   anchorKind?: unknown,
 *   anchorSourceRef?: unknown,
 *   ownerConfirmed?: unknown,
 *   reviewAt?: unknown,
 *   now?: unknown,
 * } | null | undefined} request
 * @returns {{ ok: true } | { ok: false, code: string }}
 */
export function gateAnchor(request) {
  // `now` is provider time, not part of the user payload. A missing or
  // malformed clock value is an error, not a rule rejection.
  const nowMs = toEpochMs(request?.now, 'now');

  const kindCode = ANCHOR_KINDS.indexOf(request?.anchorKind);
  const sourceIsString = typeof request?.anchorSourceRef === 'string';
  let reviewValid = false;
  let reviewMs = 0;
  try {
    reviewMs = toEpochMs(request?.reviewAt, 'reviewAt');
    reviewValid = true;
  } catch (error) {
    if (error instanceof MemoryRuleError) {
      reviewValid = false;
      reviewMs = 0;
    } else {
      throw error;
    }
  }
  const code = gateAnchorCode({
    kindCode,
    sourceIsString,
    sourceRef: sourceIsString ? request.anchorSourceRef : '',
    ownerConfirmed: request?.ownerConfirmed === true,
    reviewValid,
    reviewMs,
    nowMs,
  });
  switch (code) {
    case 0: return { ok: true };
    case 1: return fail(ANCHOR_GATE_CODES.INVALID_ANCHOR_KIND);
    case 2: return fail(ANCHOR_GATE_CODES.ANCHOR_SOURCE_REQUIRED);
    case 3: return fail(ANCHOR_GATE_CODES.OWNER_CONFIRMATION_REQUIRED);
    case 4: return fail(ANCHOR_GATE_CODES.INVALID_REVIEW_AT);
    default: return fail(ANCHOR_GATE_CODES.REVIEW_AT_NOT_FUTURE);
  }
}

/**
 * Route a write request through exactly one gate, chosen by `entry`.
 *
 * Only the fields belonging to the chosen entry are read. Extra fields from
 * the other entry can never rescue a request (e.g. anchor fields do not help
 * a curiosity request pass, and curiosity/herWords do not help an anchor
 * request skip owner confirmation). Missing or unknown `entry` is rejected.
 *
 * @param {Record<string, unknown> | null | undefined} request
 * @param {{ now?: unknown }} [context]
 * @returns {{ ok: true } | { ok: false, code: string }}
 */
export function evaluateWriteGate(request, context = {}) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    return fail(WRITE_GATE_CODES.INVALID_REQUEST);
  }
  const entry = request.entry;
  if (entry === ENTRY.CURIOSITY) {
    return gateCuriosity({ curious: request.curious, herWords: request.herWords });
  }
  if (entry === ENTRY.ANCHOR) {
    return gateAnchor({
      anchorKind: request.anchorKind,
      anchorSourceRef: request.anchorSourceRef,
      ownerConfirmed: request.ownerConfirmed,
      reviewAt: request.reviewAt,
      now: context?.now,
    });
  }
  return fail(WRITE_GATE_CODES.UNKNOWN_ENTRY);
}
