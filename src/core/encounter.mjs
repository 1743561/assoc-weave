import {
  ENCOUNTER_SOURCE_KINDS,
  ENCOUNTER_STATE,
  ENCOUNTER_TTL_MS,
} from './constants.mjs';
import { MemoryRuleError } from './errors.mjs';
import { hasVisibleText } from './text.mjs';
import { toEpochMs, toIsoTime } from './time.mjs';

/** Rejection codes returned (never thrown) by sparkEncounter. */
export const ENCOUNTER_CODES = Object.freeze({
  NOT_NOTICED: 'NOT_NOTICED',
  EXPIRED: 'EXPIRED',
  NOT_CURIOUS: 'NOT_CURIOUS',
  NO_HER_WORDS: 'NO_HER_WORDS',
  QUESTION_ID_REQUIRED: 'QUESTION_ID_REQUIRED',
});

function invalid(message) {
  return new MemoryRuleError('INVALID', message);
}

const NOVELTY_SIGNAL_KEYS = Object.freeze([
  'unfamiliarity',
  'surprise',
  'partialFamiliarity',
  'learnability',
  'cost',
]);

function zeroNoveltySignal() {
  return {
    unfamiliarity: 0,
    surprise: 0,
    partialFamiliarity: 0,
    learnability: 0,
    cost: 0,
  };
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * 设计 §3.1: noveltySignal is `{unfamiliarity, surprise, partialFamiliarity,
 * learnability, cost}` with values in 0..1 and an all-zero default. It is only
 * a candidate signal, never a fact or an automatic search trigger.
 *
 * @param {unknown} value
 */
function normalizeNoveltySignal(value) {
  if (value === undefined || value === null) return zeroNoveltySignal();
  if (!isPlainObject(value)) {
    throw invalid('createEncounter: noveltySignal must be a plain object');
  }
  for (const key of Object.keys(value)) {
    if (!NOVELTY_SIGNAL_KEYS.includes(key)) {
      throw invalid(`createEncounter: noveltySignal has unknown field ${JSON.stringify(key)}`);
    }
  }
  const normalized = zeroNoveltySignal();
  for (const key of NOVELTY_SIGNAL_KEYS) {
    if (!Object.hasOwn(value, key)) continue;
    const score = value[key];
    if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) {
      throw invalid(`createEncounter: noveltySignal.${key} must be a number between 0 and 1`);
    }
    normalized[key] = score;
  }
  return normalized;
}

/**
 * Independent copy of an Encounter's mutable containers for pure rule returns.
 *
 * @param {import('./types.mjs').Encounter} encounter
 * @returns {import('./types.mjs').Encounter}
 */
function copyEncounter(encounter) {
  const copy = { ...encounter };
  if (Array.isArray(encounter.entityKeys)) copy.entityKeys = [...encounter.entityKeys];
  if (
    encounter.noveltySignal !== null &&
    typeof encounter.noveltySignal === 'object' &&
    !Array.isArray(encounter.noveltySignal)
  ) {
    copy.noveltySignal = { ...encounter.noveltySignal };
  }
  return copy;
}

/**
 * Create an Encounter from something she merely noticed.
 *
 * This records only the sighting (state `noticed`, TTL 24h from provider
 * `now`). It does not search, does not open a question, does not write a
 * MemoryRecord and does not count as a touch (设计 v1.1 §4.6 / §6).
 *
 * Required: a non-empty `id`, valid `now`, a known `sourceKind`, non-blank
 * `sourceRef`, non-blank `observedCue`.
 * Optional: `occurredAt` (defaults to `now`), `contextSnippet` (default null),
 * `entityKeys` (default []), `noveltySignal` (default the design's all-zero
 * five-key object; partial known fields are zero-filled, unknown keys and
 * values outside the 0..1 numeric range are rejected).
 * Optional `ttlMs` (default ENCOUNTER_TTL_MS = 24h; must be a positive finite
 * number) makes the TTL `now + ttlMs`, never `occurredAt + ttlMs`.
 *
 * @param {Record<string, unknown>} [input]
 * @returns {import('./types.mjs').Encounter}
 */
export function createEncounter(input = {}) {
  const {
    id,
    now,
    occurredAt,
    sourceKind,
    sourceRef,
    observedCue,
    contextSnippet = null,
    entityKeys = [],
    noveltySignal,
    ttlMs = ENCOUNTER_TTL_MS,
  } = input ?? {};

  if (!hasVisibleText(id)) throw invalid('createEncounter: id must be a non-empty string');
  const nowIso = toIsoTime(now, 'now');
  if (!ENCOUNTER_SOURCE_KINDS.includes(sourceKind)) {
    throw invalid(`createEncounter: sourceKind must be one of ${ENCOUNTER_SOURCE_KINDS.join(', ')}`);
  }
  if (!hasVisibleText(sourceRef)) throw invalid('createEncounter: sourceRef must be a non-empty string');
  if (!hasVisibleText(observedCue)) throw invalid('createEncounter: observedCue must be a non-empty string');

  if (occurredAt !== undefined && occurredAt !== null) {
    // Validate the source event time, but never use it for TTL or createdAt.
    toEpochMs(occurredAt, 'occurredAt');
  }
  if (contextSnippet !== null && typeof contextSnippet !== 'string') {
    throw invalid('createEncounter: contextSnippet must be a string or null');
  }
  if (!Array.isArray(entityKeys) || entityKeys.some((key) => !hasVisibleText(key))) {
    throw invalid('createEncounter: entityKeys must be an array of non-empty strings');
  }
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw invalid('createEncounter: ttlMs must be a positive finite number');
  }
  const normalizedNoveltySignal = normalizeNoveltySignal(noveltySignal);

  return {
    id,
    occurredAt:
      occurredAt === undefined || occurredAt === null ? nowIso : toIsoTime(occurredAt, 'occurredAt'),
    sourceKind,
    sourceRef,
    observedCue,
    contextSnippet,
    entityKeys: [...entityKeys],
    noveltySignal: normalizedNoveltySignal,
    state: ENCOUNTER_STATE.NOTICED,
    ttlAt: toIsoTime(toEpochMs(nowIso, 'now') + ttlMs),
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

/**
 * Pure TTL predicate: has `now` reached/passed `ttlAt`?
 * State-machine eligibility (state === noticed) is checked separately by
 * sparkEncounter; this helper only answers the time question.
 *
 * @param {{ ttlAt?: unknown }} encounter
 * @param {unknown} now
 * @returns {boolean}
 */
export function isExpired(encounter, now) {
  if (encounter === null || typeof encounter !== 'object') {
    throw invalid('isExpired: encounter must be an object');
  }
  return toEpochMs(now, 'now') >= toEpochMs(encounter.ttlAt, 'encounter.ttlAt');
}

/**
 * Let her spark an encounter into an open question, but only when she says
 * `curious === true` and gives non-empty `herWords`.
 *
 * A successful call returns a fresh OpenQuestion seed and a copy of the
 * Encounter with state `sparked`. It creates NO MemoryRecord, performs NO
 * search and touches NO existing record (设计 v1.1 §4.6).
 *
 * On rule rejection the original objects are untouched and a copy of the
 * Encounter is returned:
 * - already not `noticed` (sparked/ignored/expired) → NOT_NOTICED, unchanged
 * - TTL reached → EXPIRED, state becomes `expired`
 * - curious !== true → NOT_CURIOUS, state becomes `ignored`
 * - herWords blank → NO_HER_WORDS, state becomes `ignored`
 * - missing questionId → QUESTION_ID_REQUIRED, unchanged
 *
 * @param {import('./types.mjs').Encounter} encounter
 * @param {{
 *   curious?: unknown,
 *   herWords?: unknown,
 *   now?: unknown,
 *   questionId?: unknown,
 * }} options
 * @returns {{
 *   ok: true,
 *   question: import('./types.mjs').OpenQuestionSeed,
 *   encounter: import('./types.mjs').Encounter,
 * } | {
 *   ok: false,
 *   code: string,
 *   encounter: import('./types.mjs').Encounter,
 * }}
 */
export function sparkEncounter(encounter, options = {}) {
  if (encounter === null || typeof encounter !== 'object') {
    throw invalid('sparkEncounter: encounter must be an object');
  }
  const opts = options ?? {};
  const nowIso = toIsoTime(opts.now, 'now');

  if (encounter.state !== ENCOUNTER_STATE.NOTICED) {
    return { ok: false, code: ENCOUNTER_CODES.NOT_NOTICED, encounter: copyEncounter(encounter) };
  }
  if (isExpired(encounter, nowIso)) {
    const expired = copyEncounter(encounter);
    expired.state = ENCOUNTER_STATE.EXPIRED;
    expired.updatedAt = nowIso;
    return {
      ok: false,
      code: ENCOUNTER_CODES.EXPIRED,
      encounter: expired,
    };
  }
  if (opts.curious !== true) {
    const ignored = copyEncounter(encounter);
    ignored.state = ENCOUNTER_STATE.IGNORED;
    ignored.updatedAt = nowIso;
    return {
      ok: false,
      code: ENCOUNTER_CODES.NOT_CURIOUS,
      encounter: ignored,
    };
  }
  if (!hasVisibleText(opts.herWords)) {
    const ignored = copyEncounter(encounter);
    ignored.state = ENCOUNTER_STATE.IGNORED;
    ignored.updatedAt = nowIso;
    return {
      ok: false,
      code: ENCOUNTER_CODES.NO_HER_WORDS,
      encounter: ignored,
    };
  }
  if (!hasVisibleText(opts.questionId)) {
    return {
      ok: false,
      code: ENCOUNTER_CODES.QUESTION_ID_REQUIRED,
      encounter: copyEncounter(encounter),
    };
  }

  const sparked = copyEncounter(encounter);
  sparked.state = ENCOUNTER_STATE.SPARKED;
  sparked.updatedAt = nowIso;

  return {
    ok: true,
    question: {
      id: opts.questionId,
      origin: 'encounter',
      originEncounterId: encounter.id,
      herWords: opts.herWords,
      state: 'open',
    },
    encounter: sparked,
  };
}
