/**
 * Enums and default durations from 设计 v1.1 (§4.6 / §4.7 / §8).
 * Values are plain strings so that records stay JSON-friendly.
 */

export const ENTRY = Object.freeze({
  CURIOSITY: 'curiosity',
  ANCHOR: 'anchor',
});

export const ENTRY_VALUES = Object.freeze([ENTRY.CURIOSITY, ENTRY.ANCHOR]);

export const ANCHOR_KINDS = Object.freeze([
  'owner_directive',
  'owner_confirm',
  'commitment',
  'safety',
  'key_date',
  'preference',
]);

export const CURIOSITY_STATES = Object.freeze(['fresh', 'cooling', 'dormant']);

export const TOUCH_VIA = Object.freeze(['explore', 'self_recall']);

export const ENCOUNTER_SOURCE_KINDS = Object.freeze([
  'world_look',
  'ambient_event',
  'conversation_mention',
  'tool_output',
  'read_snippet',
]);

export const ENCOUNTER_STATE = Object.freeze({
  NOTICED: 'noticed',
  SPARKED: 'sparked',
  IGNORED: 'ignored',
  EXPIRED: 'expired',
});

export const TOUCH_ATTESTATION = Object.freeze({
  SELF_REPORT: 'self_report',
  INSTRUMENTED: 'instrumented',
});

/**
 * Record states that may take part in curiosity decay / accept a touch
 * (设计 §3.2: forgotten / retracted / superseded / disputed / expired do not).
 */
export const TOUCHABLE_RECORD_STATES = Object.freeze(['active', 'provisional']);

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** Design default: 满 14 天 → cooling. Configurable at the rule call site. */
export const CURIOSITY_COOLING_AFTER_MS = 14 * DAY_MS;
/** Design default: 满 28 天（and importance below the floor）→ dormant. */
export const CURIOSITY_DORMANT_AFTER_MS = 28 * DAY_MS;
/** Design default: Encounter TTL 24h, from provider `now`. */
export const ENCOUNTER_TTL_MS = 24 * HOUR_MS;

/** Design default: importance ≥ 0.8 keeps a curiosity record out of dormant. */
export const DEFAULT_COOLING_FLOOR = 0.8;
export const DEFAULT_IMPORTANCE = 0.5;
export const DEFAULT_CONFIDENCE = 0.3;
export const DEFAULT_STORAGE_STRENGTH = 0.5;
export const DEFAULT_RETRIEVAL_STRENGTH = 1.0;
export const POLICY_VERSION = 'associative-memory-v1.1-m0';
