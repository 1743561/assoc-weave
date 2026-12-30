import {
  CURIOSITY_COOLING_AFTER_MS,
  CURIOSITY_DORMANT_AFTER_MS,
  CURIOSITY_STATES,
  DEFAULT_CONFIDENCE,
  DEFAULT_COOLING_FLOOR,
  DEFAULT_IMPORTANCE,
  DEFAULT_RETRIEVAL_STRENGTH,
  DEFAULT_STORAGE_STRENGTH,
  ENTRY,
  POLICY_VERSION,
  TOUCHABLE_RECORD_STATES,
  TOUCH_ATTESTATION,
  TOUCH_VIA,
} from './constants.mjs';
import { MemoryRuleError } from './errors.mjs';
import { hasVisibleText } from './text.mjs';
import { toEpochMs, toIsoTime } from './time.mjs';

const STATE_RANK = Object.freeze({ fresh: 0, cooling: 1, dormant: 2 });

/**
 * Rejection codes returned (never thrown) by applyCuriosityTouch.
 * `INJECTED_THIS_TURN` is the code required by 设计 v1.1 §4.2.
 */
export const TOUCH_CODES = Object.freeze({
  NOT_CURIOSITY: 'NOT_CURIOSITY',
  RECORD_NOT_TOUCHABLE: 'RECORD_NOT_TOUCHABLE',
  AT_NOT_ACCEPTED: 'AT_NOT_ACCEPTED',
  TOUCH_NOT_SUCCESSFUL: 'TOUCH_NOT_SUCCESSFUL',
  INVALID_TOUCH_VIA: 'INVALID_TOUCH_VIA',
  SOURCE_REF_REQUIRED: 'SOURCE_REF_REQUIRED',
  OPKEY_REQUIRED: 'OPKEY_REQUIRED',
  INJECTED_THIS_TURN: 'INJECTED_THIS_TURN',
  EXPLORE_REQUIRES_INQUIRY_OR_EVIDENCE: 'EXPLORE_REQUIRES_INQUIRY_OR_EVIDENCE',
  INQUIRY_NOT_IN_CONTEXT: 'INQUIRY_NOT_IN_CONTEXT',
  EVIDENCE_NOT_IN_CONTEXT: 'EVIDENCE_NOT_IN_CONTEXT',
});

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/**
 * Deep-copy plain data (objects/arrays) so a returned "new object" never
 * shares mutable arrays such as evidenceIds or touchKinds with its input.
 * Non-plain values (Date, class instances, ...) are kept by reference.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
function clonePlainData(value) {
  if (Array.isArray(value)) return value.map(clonePlainData);
  if (value !== null && typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      const copy = Object.create(prototype);
      for (const key of Object.keys(value)) {
        copy[key] = clonePlainData(value[key]);
      }
      return copy;
    }
  }
  return value;
}

/**
 * @param {import('./types.mjs').MemoryRecord} record
 * @returns {import('./types.mjs').MemoryRecord}
 */
function cloneRecord(record) {
  return /** @type {import('./types.mjs').MemoryRecord} */ (clonePlainData(record));
}

function assertDuration(value, name) {
  if (!Number.isFinite(value) || value < 0) {
    throw new MemoryRuleError('INVALID', `${name} must be a non-negative finite number of milliseconds`);
  }
}

/**
 * Only active/provisional MemoryRecord states may take part in curiosity
 * decay or accept a curiosity touch (设计 v1.1 §3.2 / §4.2 / §6).
 * Missing, null, blank, non-string or any other state (disputed / expired /
 * forgotten / retracted / superseded / archived / ...) is rejected — fail
 * closed.
 *
 * @param {unknown} state
 */
function isTouchableState(state) {
  return typeof state === 'string' && TOUCHABLE_RECORD_STATES.includes(state);
}

function toIdSet(value, field) {
  if (value === undefined || value === null) return new Set();
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return new Set(value);
  throw new MemoryRuleError('INVALID', `${field} must be an array or Set of ids`);
}

function rejectTouch(record, code, reason) {
  return { applied: false, record: cloneRecord(record), code, reason };
}

/**
 * Curiosity state as a pure function of absolute age since `lastTouchedAt`.
 * How often (or when) someone scanned does not enter this calculation.
 *
 * Boundaries are inclusive: age ≥ coolingAfterMs → cooling,
 * age ≥ dormantAfterMs → dormant.
 *
 * @param {{
 *   lastTouchedAt?: unknown,
 *   now?: unknown,
 *   coolingAfterMs?: number,
 *   dormantAfterMs?: number,
 * }} input
 * @returns {'fresh' | 'cooling' | 'dormant'}
 */
export function curiosityStateAt(input = {}) {
  const {
    lastTouchedAt,
    now,
    coolingAfterMs = CURIOSITY_COOLING_AFTER_MS,
    dormantAfterMs = CURIOSITY_DORMANT_AFTER_MS,
  } = input ?? {};
  const lastMs = toEpochMs(lastTouchedAt, 'lastTouchedAt');
  const nowMs = toEpochMs(now, 'now');
  assertDuration(coolingAfterMs, 'coolingAfterMs');
  assertDuration(dormantAfterMs, 'dormantAfterMs');
  if (dormantAfterMs < coolingAfterMs) {
    throw new MemoryRuleError('INVALID', 'dormantAfterMs must not be less than coolingAfterMs');
  }

  const ageMs = nowMs - lastMs;
  if (ageMs >= dormantAfterMs) return 'dormant';
  if (ageMs >= coolingAfterMs) return 'cooling';
  return 'fresh';
}

/**
 * Apply the 14/28-day curiosity state rule to one record.
 *
 * - Only `entry === 'curiosity'` participates; anchor is returned unchanged.
 * - State only ever moves down (fresh → cooling → dormant). An already deeper
 *   state is never promoted by a later/youthful scan.
 * - `confidence`, `importance`, evidence, herWords, storageStrength and
 *   retrievalStrength are untouched (the retrieval curve is still 待定 in
 *   the design, so this layer does not invent one).
 * - When the state changes, `downgradedAt` and `updatedAt` are set to `now`.
 * - Curiosity records with `importance ≥ coolingFloorThreshold` stop at
 *   `cooling` while the floor is enabled (design §2 I2 / §8).
 *
 * Returns a new object in every case; never mutates `record`.
 *
 * @param {import('./types.mjs').MemoryRecord} record
 * @param {{
 *   now?: unknown,
 *   coolingAfterMs?: number,
 *   dormantAfterMs?: number,
 *   coolingFloorEnabled?: boolean,
 *   coolingFloorThreshold?: number | null,
 * }} [options]
 * @returns {import('./types.mjs').MemoryRecord}
 */
export function applyDecay(record, options = {}) {
  if (record === null || typeof record !== 'object') {
    throw new MemoryRuleError('INVALID', 'applyDecay: record must be an object');
  }
  const opts = options ?? {};
  const nowIso = toIsoTime(opts.now, 'now');

  if (record.entry !== ENTRY.CURIOSITY) return cloneRecord(record);
  if (!isTouchableState(record.state)) return cloneRecord(record);

  const current = record.curiosityState ?? 'fresh';
  if (!CURIOSITY_STATES.includes(current)) {
    throw new MemoryRuleError('INVALID', `unknown curiosityState: ${String(current)}`);
  }

  let target = curiosityStateAt({
    lastTouchedAt: record.lastTouchedAt,
    now: nowIso,
    coolingAfterMs: opts.coolingAfterMs ?? CURIOSITY_COOLING_AFTER_MS,
    dormantAfterMs: opts.dormantAfterMs ?? CURIOSITY_DORMANT_AFTER_MS,
  });

  const floorThreshold =
    opts.coolingFloorThreshold === undefined ? DEFAULT_COOLING_FLOOR : opts.coolingFloorThreshold;
  const floorApplies =
    (opts.coolingFloorEnabled === undefined || opts.coolingFloorEnabled === true) &&
    typeof floorThreshold === 'number' &&
    Number.isFinite(floorThreshold);
  if (
    floorApplies &&
    target === 'dormant' &&
    typeof record.importance === 'number' &&
    Number.isFinite(record.importance) &&
    record.importance >= floorThreshold
  ) {
    target = 'cooling';
  }

  if (STATE_RANK[target] <= STATE_RANK[current]) return cloneRecord(record);

  const next = cloneRecord(record);
  next.curiosityState = target;
  next.downgradedAt = nowIso;
  next.updatedAt = nowIso;
  return next;
}

/**
 * Apply one explicit curiosity touch.
 *
 * Returns `{ applied: true, record, attestation, touch }` on success, where
 * `touch` is the provider-time, attested Touch record to persist alongside
 * the new record. On a normal rejection it returns
 * `{ applied: false, record, code, reason }` and never mutates the inputs.
 *
 * Rule order follows 设计 v1.1 §4.2 / §6:
 * - entry must be curiosity, and the record state must be active/provisional
 * - caller-supplied `at` is forbidden; `lastTouchedAt` is always provider `now`
 * - success must be strictly true, via ∈ {explore, self_recall}
 * - sourceRef and opKey must contain visible text (opKey is a required Touch
 *   field; a missing/blank opKey is rejected with code OPKEY_REQUIRED)
 * - self_recall is refused when record.id is in injectedRecordIds
 * - explore needs an inquiryId or evidenceId that exists in the supplied
 *   context sets (every supplied id must match)
 * - attestation: self_recall → self_report, explore → instrumented
 *
 * `confidence`, `importance`, `evidenceIds` and other evidence fields are
 * never changed by a touch.
 *
 * @param {import('./types.mjs').MemoryRecord} record
 * @param {Record<string, unknown>} touch
 * @param {{
 *   now?: unknown,
 *   injectedRecordIds?: string[] | Set<string> | null,
 *   inquiryIds?: string[] | Set<string> | null,
 *   evidenceIds?: string[] | Set<string> | null,
 * }} [options]
 * @returns {{
 *   applied: boolean,
 *   record: import('./types.mjs').MemoryRecord,
 *   code?: string,
 *   reason?: string,
 *   attestation?: 'self_report' | 'instrumented',
 *   touch?: Record<string, unknown>,
 * }}
 */
export function applyCuriosityTouch(record, touch, options = {}) {
  if (record === null || typeof record !== 'object') {
    throw new MemoryRuleError('INVALID', 'applyCuriosityTouch: record must be an object');
  }
  if (touch === null || typeof touch !== 'object' || Array.isArray(touch)) {
    throw new MemoryRuleError('INVALID', 'applyCuriosityTouch: touch must be an object');
  }
  const opts = options ?? {};
  const nowIso = toIsoTime(opts.now, 'now');

  if (record.entry !== ENTRY.CURIOSITY) {
    return rejectTouch(record, TOUCH_CODES.NOT_CURIOSITY, 'only entry=curiosity records accept curiosity_touch');
  }
  if (!isTouchableState(record.state)) {
    return rejectTouch(
      record,
      TOUCH_CODES.RECORD_NOT_TOUCHABLE,
      'record state must be active or provisional to accept curiosity_touch',
    );
  }
  if (hasOwn(touch, 'at') || hasOwn(opts, 'at')) {
    return rejectTouch(
      record,
      TOUCH_CODES.AT_NOT_ACCEPTED,
      'touch.at is not accepted; the time always comes from provider now',
    );
  }
  if (touch.success !== true) {
    return rejectTouch(record, TOUCH_CODES.TOUCH_NOT_SUCCESSFUL, 'only success === true applies a touch');
  }
  if (!TOUCH_VIA.includes(touch.via)) {
    return rejectTouch(record, TOUCH_CODES.INVALID_TOUCH_VIA, 'via must be explore or self_recall');
  }
  if (!hasVisibleText(touch.sourceRef)) {
    return rejectTouch(record, TOUCH_CODES.SOURCE_REF_REQUIRED, 'success=true requires a non-blank sourceRef');
  }
  if (!hasVisibleText(touch.opKey)) {
    return rejectTouch(record, TOUCH_CODES.OPKEY_REQUIRED, 'success=true requires a non-blank opKey');
  }

  if (touch.via === 'self_recall') {
    const injected = toIdSet(opts.injectedRecordIds, 'injectedRecordIds');
    if (injected.has(record.id)) {
      return rejectTouch(
        record,
        TOUCH_CODES.INJECTED_THIS_TURN,
        'this record was injected/shown this turn and cannot count as self_recall',
      );
    }
  } else {
    const inquiryId = hasVisibleText(touch.inquiryId) ? touch.inquiryId : null;
    const evidenceId = hasVisibleText(touch.evidenceId) ? touch.evidenceId : null;
    if (inquiryId === null && evidenceId === null) {
      return rejectTouch(
        record,
        TOUCH_CODES.EXPLORE_REQUIRES_INQUIRY_OR_EVIDENCE,
        'explore requires a real inquiryId or evidenceId',
      );
    }
    if (inquiryId !== null && !toIdSet(opts.inquiryIds, 'inquiryIds').has(inquiryId)) {
      return rejectTouch(
        record,
        TOUCH_CODES.INQUIRY_NOT_IN_CONTEXT,
        'explore inquiryId is not in this turn inquiry context',
      );
    }
    if (evidenceId !== null && !toIdSet(opts.evidenceIds, 'evidenceIds').has(evidenceId)) {
      return rejectTouch(
        record,
        TOUCH_CODES.EVIDENCE_NOT_IN_CONTEXT,
        'explore evidenceId is not in this turn evidence context',
      );
    }
  }

  const via = touch.via;
  const attestation =
    via === 'self_recall' ? TOUCH_ATTESTATION.SELF_REPORT : TOUCH_ATTESTATION.INSTRUMENTED;
  const previousCount = typeof record.touchCount === 'number' && Number.isFinite(record.touchCount)
    ? record.touchCount
    : 0;

  const nextRecord = cloneRecord(record);
  const previousKinds = Array.isArray(nextRecord.touchKinds) ? nextRecord.touchKinds : [];
  nextRecord.curiosityState = 'fresh';
  nextRecord.lastTouchedAt = nowIso;
  nextRecord.touchCount = previousCount + 1;
  nextRecord.touchKinds = [...previousKinds, via];
  nextRecord.updatedAt = nowIso;

  const appliedTouch = {
    recordId: record.id,
    ...(touch.questionId !== undefined ? { questionId: touch.questionId } : {}),
    ...(touch.inquiryId !== undefined ? { inquiryId: touch.inquiryId } : {}),
    ...(touch.evidenceId !== undefined ? { evidenceId: touch.evidenceId } : {}),
    via,
    success: true,
    attestation,
    at: nowIso,
    opKey: touch.opKey,
    sourceRef: touch.sourceRef,
  };

  return { applied: true, record: nextRecord, attestation, touch: appliedTouch };
}

/**
 * Small factory for well-formed curiosity records used by the pure-rule
 * tests and by future adapters. It does NOT run the write gate: callers must
 * pass gateCuriosity before creating a long-term record from an appraisal.
 *
 * Extra known fields (e.g. lastTouchedAt, touchCount, state, evidenceIds)
 * may be overridden through the input for fixture convenience.
 *
 * @param {Record<string, unknown> & { id?: string, now?: unknown, gist?: string, herWords?: string }} [input]
 * @returns {import('./types.mjs').MemoryRecord}
 */
export function newCuriosityRecord(input = {}) {
  const {
    id,
    now,
    gist,
    herWords,
    kind = 'episodic',
    state = 'provisional',
    domain = 'world',
    scope = 'owner:desk',
    confidence = DEFAULT_CONFIDENCE,
    importance = DEFAULT_IMPORTANCE,
    storageStrength = DEFAULT_STORAGE_STRENGTH,
    retrievalStrength = DEFAULT_RETRIEVAL_STRENGTH,
    evidenceIds = [],
    fromQuestionId = null,
    policyVersion = POLICY_VERSION,
    ...overrides
  } = input ?? {};

  if (!hasVisibleText(id)) {
    throw new MemoryRuleError('INVALID', 'newCuriosityRecord: id must be a non-empty string');
  }
  if (!hasVisibleText(gist)) {
    throw new MemoryRuleError('INVALID', 'newCuriosityRecord: gist must be a non-empty string');
  }
  if (!hasVisibleText(herWords)) {
    throw new MemoryRuleError(
      'NO_HER_WORDS',
      'newCuriosityRecord: herWords must be non-empty (run gateCuriosity first)',
    );
  }
  if (!Array.isArray(evidenceIds)) {
    throw new MemoryRuleError('INVALID', 'newCuriosityRecord: evidenceIds must be an array');
  }
  const nowIso = toIsoTime(now, 'now');

  const record = {
    id,
    kind,
    entry: ENTRY.CURIOSITY,
    gist,
    herWords,
    state,
    scope,
    domain,
    confidence,
    importance,
    storageStrength,
    retrievalStrength,
    evidenceIds: [...evidenceIds],
    fromQuestionId,
    validFrom: nowIso,
    validTo: null,
    expiresAt: null,
    curiosityState: 'fresh',
    lastTouchedAt: nowIso,
    touchCount: 0,
    touchKinds: [],
    downgradedAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    policyVersion,
    ...overrides,
  };
  return cloneRecord(record);
}
