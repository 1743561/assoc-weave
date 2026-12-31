/**
 * M15-08 — shared-state gate seam + owner:desk-only fallback.
 *
 * M0-06 has NOT produced a real fish `privacy.sharedSession` / generation
 * reader and DEC-08 is still undecided. This module therefore cannot and does
 * not turn shared access on:
 *
 *   - default (no reader): `sharedKnown:false`, only the literal owner:desk
 *     channel passes. This is a fallback, not a shared-state verdict.
 *   - injected reader (test seam for the eventual M0-06 API): the reader is
 *     called afresh on EVERY check; nothing about an earlier allow is cached.
 *     Only `{shared:false, generation:<valid>}` on owner:desk is allowed.
 *     `shared:true`, a revoked flag, a changed generation, a thrown/timed-out
 *     reader, a thenable (the gate is synchronous), missing fields or any
 *     unknown value all fail closed.
 *
 * Generation binding lives in Session Gate: the gate stores the generation it
 * saw at bind time and passes it back as `expectedGeneration` on every later
 * authorize. A different generation is refused, which invalidates the old
 * binding; a fresh bind re-reads the reader from scratch.
 *
 * Returned verdict: `{allowed, reason, evidence}`. The evidence always says
 * `sharedAccessEnabled:false` — this module never claims shared access has
 * been verified or enabled. The policy-level `sharedKnown` flag only reflects
 * whether the most recent check obtained a complete shared/generation state
 * (it starts false); `hasReader` says whether a reader is configured.
 */

import { OWNER_DESK_CHANNEL } from '../contract/contract-shape.mjs';

export const SHARED_POLICY_MODE = Object.freeze({
  OWNER_DESK_ONLY_FALLBACK: 'owner-desk-only-fallback',
  INJECTED_READER: 'injected-reader',
});

export const SHARED_POLICY_CODE = Object.freeze({
  /** allowed: no reader exists, owner:desk only (sharedKnown:false). */
  OWNER_DESK_ONLY_FALLBACK: 'owner-desk-only-fallback',
  /** allowed: an injected reader returned shared=false with a valid generation. */
  SHARED_FALSE_OWNER_DESK: 'shared-false-owner-desk',
  CHANNEL_NOT_OWNER_DESK: 'channel-not-owner-desk',
  INVALID_SESSION_ID: 'invalid-session-id',
  /** fail-closed: the session is marked shared and shared access is not enabled. */
  SHARED_TRUE: 'shared-true',
  SHARED_REVOKED: 'shared-revoked',
  READER_ERROR: 'shared-reader-error',
  READER_TIMEOUT: 'shared-reader-timeout',
  READER_ASYNC: 'shared-reader-async',
  READER_INVALID: 'shared-reader-invalid',
  /** fail-closed: the timeout clock threw, returned a non-number or went backwards. */
  CLOCK_UNAVAILABLE: 'shared-clock-unavailable',
  SHARED_FIELD_MISSING: 'shared-field-missing',
  GENERATION_FIELD_MISSING: 'shared-generation-missing',
  SHARED_UNKNOWN: 'shared-unknown',
  GENERATION_INVALID: 'shared-generation-invalid',
  REVOKED_INVALID: 'shared-revoked-invalid',
  GENERATION_CHANGED: 'shared-generation-changed',
});

/** Default budget for one (synchronous) reader call, measured with `clock`. */
export const DEFAULT_SHARED_READER_TIMEOUT_MS = 250;

function isThenable(value) {
  return (
    value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function'
  );
}

/** A generation is a non-empty string or a finite number; nothing is coerced. */
export function isValidSharedGeneration(value) {
  return (
    (typeof value === 'string' && value.length > 0)
    || (typeof value === 'number' && Number.isFinite(value))
  );
}

function errorNameOf(error) {
  if (error && typeof error.name === 'string') return error.name;
  return typeof error;
}

/**
 * @param {{
 *   reader?: Function | { read: Function } | null,
 *   timeoutMs?: number,
 *   clock?: () => number,
 * }} [options]
 * @returns {{
 *   mode: string,
 *   sharedKnown: boolean,
 *   hasReader: boolean,
 *   sharedAccessEnabled: false,
 *   check: (input: object) => {allowed: boolean, reason: string, evidence: object},
 *   __debug: () => object,
 * }}
 */
export function createSharedPolicy(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const reader = opts.reader ?? null;
  const readerIsFunction = typeof reader === 'function';
  const readerIsObject = reader !== null
    && (typeof reader === 'object' || typeof reader === 'function')
    && typeof reader.read === 'function';
  if (reader !== null && !readerIsFunction && !readerIsObject) {
    throw new TypeError('createSharedPolicy: reader must be a function or expose read()');
  }

  const timeoutMs = opts.timeoutMs === undefined
    ? DEFAULT_SHARED_READER_TIMEOUT_MS
    : opts.timeoutMs;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new TypeError('createSharedPolicy: timeoutMs must be a non-negative finite number');
  }
  const explicitClock = opts.clock !== undefined && opts.clock !== null;
  if (explicitClock && typeof opts.clock !== 'function') {
    throw new TypeError('createSharedPolicy: clock must be a function');
  }
  const clock = explicitClock ? opts.clock : () => Date.now();
  const hasReader = reader !== null;
  const mode = hasReader
    ? SHARED_POLICY_MODE.INJECTED_READER
    : SHARED_POLICY_MODE.OWNER_DESK_ONLY_FALLBACK;

  const stats = { checks: 0, allowed: 0, denied: 0, readerCalls: 0 };
  let lastReason = null;
  let lastSharedKnown = false;

  /** Read the timeout clock; an unavailable/invalid value is fail-closed. */
  function readClock() {
    let value;
    try {
      value = clock();
    } catch {
      return { ok: false, value: null };
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { ok: false, value: null };
    }
    return { ok: true, value };
  }

  function makeResult(allowed, reason, evidence, expectedGeneration) {
    stats.checks += 1;
    if (allowed) stats.allowed += 1;
    else stats.denied += 1;
    lastReason = reason;
    const fullEvidence = Object.freeze({
      mode,
      source: hasReader ? 'reader' : 'no-reader',
      sharedKnown: false,
      shared: null,
      generation: null,
      revoked: false,
      readerCalled: false,
      expectedGeneration: isValidSharedGeneration(expectedGeneration)
        ? expectedGeneration
        : null,
      sharedAccessEnabled: false,
      ...evidence,
    });
    lastSharedKnown = fullEvidence.sharedKnown === true;
    return Object.freeze({ allowed, reason, evidence: fullEvidence });
  }

  /**
   * Re-read the reader every call and decide one (synchronous) request.
   *
   * `expectedGeneration` is the generation accepted at bind time. When given,
   * any different value from the reader is a hard refusal.
   */
  function check(input) {
    const request = input && typeof input === 'object' ? input : {};
    const { sessionId, channelId, expectedGeneration } = request;
    const ownerId = typeof request.ownerId === 'string' ? request.ownerId : null;

    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return makeResult(false, SHARED_POLICY_CODE.INVALID_SESSION_ID, {}, expectedGeneration);
    }
    if (channelId !== OWNER_DESK_CHANNEL) {
      return makeResult(false, SHARED_POLICY_CODE.CHANNEL_NOT_OWNER_DESK, {}, expectedGeneration);
    }

    // Default: no reader => owner:desk only. Do NOT say shared is known.
    if (!hasReader) {
      return makeResult(true, SHARED_POLICY_CODE.OWNER_DESK_ONLY_FALLBACK, {}, expectedGeneration);
    }

    const startRead = readClock();
    if (!startRead.ok) {
      return makeResult(
        false,
        SHARED_POLICY_CODE.CLOCK_UNAVAILABLE,
        {},
        expectedGeneration,
      );
    }
    const started = startRead.value;
    stats.readerCalls += 1;

    const readerInput = { sessionId, channelId, ownerId,
      ...(typeof request.descriptorId === 'string' ? { descriptorId: request.descriptorId } : {}) };
    let raw;
    try {
      raw = readerIsFunction ? reader(readerInput) : reader.read(readerInput);
    } catch (error) {
      return makeResult(
        false,
        SHARED_POLICY_CODE.READER_ERROR,
        { readerCalled: true, errorName: errorNameOf(error) },
        expectedGeneration,
      );
    }

    if (isThenable(raw)) {
      // The Session Gate is synchronous: a Promise cannot be verified here.
      return makeResult(
        false,
        SHARED_POLICY_CODE.READER_ASYNC,
        { readerCalled: true },
        expectedGeneration,
      );
    }

    const endRead = readClock();
    if (!endRead.ok) {
      return makeResult(
        false,
        SHARED_POLICY_CODE.CLOCK_UNAVAILABLE,
        { readerCalled: true },
        expectedGeneration,
      );
    }
    const ended = endRead.value;
    if (ended < started) {
      return makeResult(
        false,
        SHARED_POLICY_CODE.CLOCK_UNAVAILABLE,
        { readerCalled: true },
        expectedGeneration,
      );
    }
    if (ended - started > timeoutMs) {
      return makeResult(
        false,
        SHARED_POLICY_CODE.READER_TIMEOUT,
        { readerCalled: true, elapsedMs: ended - started },
        expectedGeneration,
      );
    }

    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return makeResult(
        false,
        SHARED_POLICY_CODE.READER_INVALID,
        { readerCalled: true },
        expectedGeneration,
      );
    }

    let shared;
    let generation;
    let revoked;
    try {
      shared = raw.shared;
      generation = raw.generation;
      revoked = raw.revoked;
    } catch (error) {
      return makeResult(
        false,
        SHARED_POLICY_CODE.READER_ERROR,
        { readerCalled: true, errorName: errorNameOf(error) },
        expectedGeneration,
      );
    }

    if (shared === undefined) {
      return makeResult(
        false,
        SHARED_POLICY_CODE.SHARED_FIELD_MISSING,
        { readerCalled: true },
        expectedGeneration,
      );
    }
    if (typeof shared !== 'boolean') {
      return makeResult(
        false,
        SHARED_POLICY_CODE.SHARED_UNKNOWN,
        { readerCalled: true },
        expectedGeneration,
      );
    }
    if (generation === undefined) {
      return makeResult(
        false,
        SHARED_POLICY_CODE.GENERATION_FIELD_MISSING,
        { readerCalled: true },
        expectedGeneration,
      );
    }
    if (!isValidSharedGeneration(generation)) {
      return makeResult(
        false,
        SHARED_POLICY_CODE.GENERATION_INVALID,
        { readerCalled: true },
        expectedGeneration,
      );
    }
    if (revoked !== undefined && typeof revoked !== 'boolean') {
      return makeResult(
        false,
        SHARED_POLICY_CODE.REVOKED_INVALID,
        { readerCalled: true },
        expectedGeneration,
      );
    }

    const complete = {
      readerCalled: true,
      sharedKnown: true,
      shared,
      generation,
      revoked: revoked === true,
    };

    if (revoked === true) {
      return makeResult(false, SHARED_POLICY_CODE.SHARED_REVOKED, complete, expectedGeneration);
    }
    if (shared === true) {
      return makeResult(false, SHARED_POLICY_CODE.SHARED_TRUE, complete, expectedGeneration);
    }
    if (expectedGeneration !== undefined && expectedGeneration !== generation) {
      return makeResult(
        false,
        SHARED_POLICY_CODE.GENERATION_CHANGED,
        complete,
        expectedGeneration,
      );
    }
    return makeResult(true, SHARED_POLICY_CODE.SHARED_FALSE_OWNER_DESK, complete, expectedGeneration);
  }

  function __debug() {
    return {
      mode,
      hasReader,
      // True only after a check obtained a complete shared/generation state.
      sharedKnown: lastSharedKnown,
      sharedAccessEnabled: false,
      timeoutMs,
      checks: stats.checks,
      allowed: stats.allowed,
      denied: stats.denied,
      readerCalls: stats.readerCalls,
      lastReason,
    };
  }

  return {
    mode,
    hasReader,
    sharedAccessEnabled: false,
    timeoutMs,
    get sharedKnown() {
      return lastSharedKnown;
    },
    check,
    __debug,
  };
}
