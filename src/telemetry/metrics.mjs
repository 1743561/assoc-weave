/**
 * X-07 — metrics dictionary metadata + denominator arithmetic (pure).
 *
 * This module is the pure dictionary/denominator layer: no I/O, no clock,
 * no database, nothing sent anywhere. The X-07 production wiring is the
 * separate in-memory collector (`src/telemetry/collector.mjs`) injected by
 * the provider; `METRIC_DICTIONARY[*].wiring` says whether real events feed
 * a metric's inputs (PARTIAL) or not (NOT_WIRED). Fixture denominator rules
 * live in test/metrics-fixture.test.mjs; real-path wiring is covered by
 * test/telemetry-wiring.test.mjs.
 *
 * Status vocabulary used in METRIC_DICTIONARY.use:
 *   'hard'        zero-tolerance implementation invariant only
 *                 (touch_side_effects=0 after system injection;
 *                  deletion_residual=0 on live surfaces after forget)
 *   'observation' reported only. Never a gate, never a hard threshold.
 *   'schema_only' definition reserved, no data yet (X-08).
 *
 * Every metric is "observation only" unless listed as 'hard' above. In
 * particular write_gate_pass_rate, recall_success, callback_hit, mode_misroute,
 * encounter_*, tool_share, index_* and touch_attestation are NOT hard
 * acceptance. The hard Write Gate itself is proven by its truth-table tests,
 * not by the pass-rate number.
 */

import { ANCHOR_KINDS } from '../core/constants.mjs';
import { describeModeShare, MODE_VALUES } from '../services/mode-router.mjs';

const OBSERVATION = 'observation';
const HARD = 'hard';
const SCHEMA_ONLY = 'schema_only';
/** No real production event feeds this metric's inputs yet. */
export const NOT_WIRED = 'NOT_WIRED';
/** Some real production events now feed this metric's inputs (X-07 wiring). */
export const PARTIAL = 'PARTIAL';

/**
 * Compact machine-readable index of the dictionary. Full definitions,
 * exclusion lists and evidence links live in design/metrics-dictionary.md;
 * this object is only what tests need to keep names/usage/windows aligned.
 */
export const METRIC_DICTIONARY = Object.freeze({
  write_gate_pass_rate: Object.freeze({
    unit: 'ratio',
    use: OBSERVATION,
    wiring: PARTIAL,
    window: '7d rolling (dictionary default)',
    judge: 'write-service gate outcome (auto)',
    status: 'partial production events (write_gate_attempt); no full rollup',
  }),
  recall_success: Object.freeze({
    unit: 'ratio',
    use: OBSERVATION,
    wiring: PARTIAL,
    window: '14d outcome after candidate; 7d candidate cohort (dictionary default)',
    judge: 'owner blind review / sampled use label',
    status: 'partial production events (recall_candidate); no success label',
  }),
  callback_hit: Object.freeze({
    unit: 'ratio',
    use: OBSERVATION,
    wiring: PARTIAL,
    window: 'next user turn; 7d cohort (dictionary default)',
    judge: 'owner annotation (caught / followed up / adopted)',
    status: 'partial: callback_said.hit (record_understanding status=followed; her use claim, not owner annotation)',
  }),
  callback_said: Object.freeze({
    unit: 'count',
    use: OBSERVATION,
    wiring: PARTIAL,
    window: '7d rolling (dictionary default)',
    judge: 'post-output trace (auto)',
    status: 'partial: record_understanding ok (non-replay) emits callback_said; not post-output trace',
  }),
  callback_dropped: Object.freeze({
    unit: 'count',
    use: OBSERVATION,
    wiring: PARTIAL,
    window: '7d rolling (dictionary default)',
    judge: 'projection drop reason (auto)',
    status: 'partial production events (callback_dropped); no reason breakdown',
  }),
  encounter_spark_rate: Object.freeze({
    unit: 'ratio',
    use: OBSERVATION,
    wiring: PARTIAL,
    window: '7d noticed cohort, closed after TTL (dictionary default)',
    judge: 'encounter state (auto)',
    status: 'partial production events (encounter_noticed/outcome)',
  }),
  encounter_distraction_rate: Object.freeze({
    unit: 'ratio',
    use: OBSERVATION,
    wiring: PARTIAL,
    window: 'observed follow-up after noticed encounter (dictionary default)',
    judge: 'owner annotation / sampled follow-up label',
    status: 'partial: encounter_distraction events via gated handle.internal.encounter.markDistraction (owner boolean label); summary.encounter.distraction; manual labels only, bounded per-owner in-memory',
  }),
  mode_misroute: Object.freeze({
    unit: 'ratio',
    use: OBSERVATION,
    wiring: PARTIAL,
    window: '7d rolling (dictionary default)',
    judge: 'owner/her correction or manual sampling',
    status: 'partial production events (mode_route); no correction label',
  }),
  dormant_revive: Object.freeze({
    unit: 'count + ratio',
    use: OBSERVATION,
    wiring: PARTIAL,
    window: '30d revive events; 14d / 30d mature reuse windows',
    judge: 'aw_touch successful touch (auto)',
    status: 'partial production events (touch_applied fromState/toState); no 14/30 reuse',
  }),
  contradiction_age: Object.freeze({
    unit: 'count + days',
    use: OBSERVATION,
    wiring: PARTIAL,
    window: 'as-of snapshot, all open contradictions',
    judge: 'aw_contradiction open state (auto)',
    status: 'partial production events (contradiction_open/close); no age snapshot',
  }),
  provenance_coverage: Object.freeze({
    unit: 'ratio',
    use: OBSERVATION,
    wiring: PARTIAL,
    window: 'as-of snapshot, non-forgotten records',
    judge: 'canonical provenance links (auto)',
    status: 'readout snapshot: handle.internal.metrics().readouts.provenanceCoverage (counts only)',
  }),
  deletion_residual: Object.freeze({
    unit: 'count per forget',
    use: HARD,
    wiring: PARTIAL,
    window: 'at forget and post-cleanup verification',
    judge: 'cleanup-service probe (auto)',
    status: 'partial: forget_cleanup event count from control delete / cleanup.deletionResidual; live surfaces only',
  }),
  index_lag: Object.freeze({
    unit: 'milliseconds',
    use: OBSERVATION,
    wiring: PARTIAL,
    window: 'last successful batch that indexed rows (aw_meta)',
    judge: 'indexer metrics (auto)',
    status: 'readout snapshot: readouts.index.index_lag from indexer.metrics(); provider-wide',
  }),
  index_retry: Object.freeze({
    unit: 'count',
    use: OBSERVATION,
    wiring: PARTIAL,
    window: 'cumulative since DB init (aw_meta)',
    judge: 'indexer metrics (auto)',
    status: 'readout snapshot: readouts.index.index_retry from indexer.metrics(); provider-wide',
  }),
  touch_side_effects: Object.freeze({
    unit: 'count of changed fields',
    use: HARD,
    wiring: PARTIAL,
    window: '50-injection acceptance run; per-projection check (dictionary default)',
    judge: 'before/after snapshot diff around handle.projectForStep (auto)',
    status: 'partial: touch_side_effects_check events on every real projectForStep (all-record touch-field before/after diff; count = changed fields + added/removed records); 50-injection acceptance still 0; in-memory only',
  }),
  touch_attestation: Object.freeze({
    unit: 'distribution + ratio',
    use: OBSERVATION,
    wiring: PARTIAL,
    window: '30d rolling (dictionary default)',
    judge: 'aw_touch.attestation; sampling for self_report',
    status: 'partial production events (touch_applied attestation); no sampling',
  }),
  anchor_stats: Object.freeze({
    unit: 'count + ratio',
    use: OBSERVATION,
    wiring: PARTIAL,
    window: 'as-of snapshot + 30d review cycle (dictionary default)',
    judge: 'anchor fields / anchor_reviewed audit (auto)',
    status: 'readout snapshot: readouts.anchorStats from anchor records + anchor_reviewed audits',
  }),
  dependency_autonomy: Object.freeze({
    unit: 'survey + counts',
    use: SCHEMA_ONLY,
    wiring: PARTIAL,
    window: 'baseline + 30-day follow-up (design §9)',
    judge: 'owner questionnaire + pause/refuse/disconnect counts',
    status: 'partial: dependency_autonomy events via gated handle.internal.recordDependencyAutonomy (X-08 validated response; sampleId+wave); summary.dependencyAutonomy (bounded per-owner in-memory, latest per sampleId+wave wins); real X-08 responses still pending, no data fabricated',
  }),
  tool_share: Object.freeze({
    unit: 'ratio',
    use: OBSERVATION,
    wiring: PARTIAL,
    window: '7d rolling of her self-initiated turns (design §4.5)',
    judge: 'her mode tag + owner sampled review',
    status: 'partial: summary.toolShare lifetime + window7d (7-day UTC rolling, anchored to collector now / summary nowIso; fallback latest event day) from mode_route events (selfInitiated/userRequested flags; descriptive only)',
  }),
});

export const METRIC_NAMES = Object.freeze(Object.keys(METRIC_DICTIONARY));

/** The only fields a metrics event may carry: ids, enums, counts, hashes. */
export const METRIC_EVENT_ID_FIELDS = Object.freeze([
  'recordId', 'opKey', 'turnId', 'inquiryId', 'evidenceId', 'callbackId',
  'contradictionId', 'encounterId', 'touchId', 'sampleId', 'checkId',
]);

export const METRIC_EVENT_FIELDS = Object.freeze([
  'metric', 'at', 'outcome', 'reason', 'entry', 'mode', 'via', 'attestation',
  'fromState', 'toState', 'value', 'count', 'hash', 'replayed', 'hit',
  'distracted', 'reviewed', 'sampled', 'sampleConfirmed', 'selfInitiated',
  'userRequested', 'wave', 'lessRealContact', 'canRefuse', 'canPause',
  'pausedCount', 'refusedCount', 'disconnectedCount',
  ...METRIC_EVENT_ID_FIELDS,
]);

/**
 * Fields that would put raw prose (herWords/gist/quote/url/snippet...) into a
 * metric stream. They are listed only so tests can assert rejection; they are
 * NOT allowed in an event.
 */
export const METRIC_EVENT_FORBIDDEN_FIELDS = Object.freeze([
  'herWords', 'gist', 'quote', 'text', 'body', 'content', 'title', 'snippet',
  'url', 'transcript', 'message', 'note', 'detail',
]);

/**
 * Closed value sets for the enum-like event fields. A validator that only
 * checked "is a string" would let prose travel through `outcome`/`reason`.
 * Every enum is therefore a whitelist; anything else (including raw text,
 * unknown values or empty strings) is rejected.
 */
export const METRIC_EVENT_ENUM_VALUES = Object.freeze({
  wave: Object.freeze(['baseline', 'day30']),
  entry: Object.freeze(['curiosity', 'anchor']),
  via: Object.freeze(['explore', 'self_recall']),
  attestation: Object.freeze(['self_report', 'instrumented']),
  fromState: Object.freeze(['fresh', 'cooling', 'dormant']),
  toState: Object.freeze(['fresh', 'cooling', 'dormant']),
  outcome: Object.freeze([
    'passed', 'not_curious', 'no_her_words', 'pending_sensitive', 'invalid',
    'used', 'not_used', 'corrected', 'pending', 'dropped',
    'hit', 'miss', 'awaiting',
    'noticed', 'sparked', 'ignored', 'expired',
    'correct', 'misroute', 'applied', 'rejected', 'recorded', 'renewed',
    'retracted', 'deleted', 'ok', 'failed',
  ]),
  reason: Object.freeze([
    'NOT_CURIOUS', 'NO_HER_WORDS', 'quota', 'dnm', 'filter', 'limit', 'dedupe',
    'duplicate', 'expired', 'ttl', 'injected_this_turn', 'not_in_context',
    'not_owner', 'invalid', 'not_applicable', 'unknown',
  ]),
});

/** The only event/metric names the envelope validator accepts. */
export const METRIC_EVENT_NAMES = Object.freeze([...new Set([
  ...METRIC_NAMES,
  'write_gate_attempt', 'recall_candidate', 'recall_outcome', 'callback_said',
  'callback_admitted', 'callback_dropped', 'callback_hit',
  'encounter_noticed', 'encounter_outcome', 'mode_route', 'mode_correction',
  'touch_applied', 'touch_sample', 'decay_transition', 'dnm_filtered',
  'contradiction_open', 'contradiction_close', 'anchor_review', 'forget_cleanup',
  'index_pass', 'index_fail', 'provenance_snapshot', 'tool_turn',
  'encounter_distraction', 'touch_side_effects_check',
])]);

const ALLOWED_EVENT_FIELDS = new Set(METRIC_EVENT_FIELDS);
const EVENT_ID_FIELDS = new Set(METRIC_EVENT_ID_FIELDS);
const MODE_SET = new Set(MODE_VALUES);
const EVENT_NAME_SET = new Set(METRIC_EVENT_NAMES);
const BOOLEAN_EVENT_FIELDS = Object.freeze([
  'replayed', 'hit', 'distracted', 'reviewed', 'sampled', 'sampleConfirmed',
  'selfInitiated', 'userRequested',
]);
/** ids must be machine slugs: ASCII id chars, no whitespace, no prose. */
const MAX_JOIN_ID_LENGTH = 200;
export const METRIC_JOIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@#=-]{0,199}$/;
/** True only for the ASCII id-slug form accepted by validateMetricEvent. */
export function isSafeMetricJoinId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_JOIN_ID_LENGTH
    && METRIC_JOIN_ID_PATTERN.test(value);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireArray(value, name) {
  if (!Array.isArray(value)) throw new TypeError(`${name}: expected an array`);
  return value;
}

function round(value, digits = 6) {
  if (value === null || value === undefined || !Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Validate the shared envelope of a proposed metric event. It is intentionally
 * strict: unknown keys fail, so a producer cannot smuggle prose through a
 * custom field. No storage/transport is implied.
 *
 * A valid event carries at least metric + at, plus any join ids it has
 * (recordId / opKey / turnId / mode ...). `at` must parse as an ISO time.
 *
 * @returns {{ ok: boolean, violations: string[] }}
 */
export function validateMetricEvent(event) {
  const violations = [];
  if (!isPlainObject(event)) {
    return { ok: false, violations: ['event must be a plain object'] };
  }
  for (const key of Object.keys(event)) {
    if (!ALLOWED_EVENT_FIELDS.has(key)) violations.push(`field not allowed: ${key}`);
  }
  if (typeof event.metric !== 'string' || !EVENT_NAME_SET.has(event.metric)) {
    violations.push(`metric must be one of the ${METRIC_EVENT_NAMES.length} whitelisted names`);
  }
  if (typeof event.at !== 'string' || Number.isNaN(Date.parse(event.at))) {
    violations.push('at must be an ISO time string');
  }
  const hasJoinId = METRIC_EVENT_ID_FIELDS.some(
    (field) => event[field] !== undefined && event[field] !== null,
  );
  if (!hasJoinId) {
    violations.push('event must carry at least one join id or sampleId');
  }
  for (const field of EVENT_ID_FIELDS) {
    if (event[field] === undefined || event[field] === null) continue;
    if (
      typeof event[field] !== 'string'
      || event[field].length === 0
      || event[field].length > MAX_JOIN_ID_LENGTH
      || !isSafeMetricJoinId(event[field])
    ) {
      violations.push(`${field} must be a short ASCII id slug (no prose)`);
    }
  }
  if (event.mode !== undefined && event.mode !== null && !MODE_SET.has(event.mode)) {
    violations.push(`mode must be one of ${MODE_VALUES.join('/')}`);
  }
  for (const [field, allowed] of Object.entries(METRIC_EVENT_ENUM_VALUES)) {
    if (event[field] === undefined || event[field] === null) continue;
    if (typeof event[field] !== 'string' || !allowed.includes(event[field])) {
      violations.push(`${field} must be one of ${allowed.join('/')}`);
    }
  }
  for (const field of BOOLEAN_EVENT_FIELDS) {
    if (event[field] === undefined || event[field] === null) continue;
    if (typeof event[field] !== 'boolean') {
      violations.push(`${field} must be a boolean`);
    }
  }
  if (
    event.hash !== undefined
    && event.hash !== null
    && (typeof event.hash !== 'string' || !/^[0-9a-f]{8,128}$/i.test(event.hash))
  ) {
    violations.push('hash must be a hex digest (never prose)');
  }
  for (const field of ['value', 'count']) {
    if (event[field] === undefined) continue;
    if (!Number.isFinite(event[field])) violations.push(`${field} must be a finite number`);
    else if (event[field] < 0) violations.push(`${field} must be a non-negative finite number`);
  }
  // dependency_autonomy questionnaire fields: ordinal 1..5 and non-negative
  // integer counts; anything else (prose, float, out-of-range) is rejected.
  for (const field of ['lessRealContact', 'canRefuse', 'canPause']) {
    if (event[field] === undefined) continue;
    if (!Number.isInteger(event[field]) || event[field] < 1 || event[field] > 5) {
      violations.push(`${field} must be an integer in 1..5`);
    }
  }
  for (const field of ['pausedCount', 'refusedCount', 'disconnectedCount']) {
    if (event[field] === undefined) continue;
    if (!Number.isInteger(event[field]) || event[field] < 0) {
      violations.push(`${field} must be a non-negative integer`);
    }
  }
  return { ok: violations.length === 0, violations };
}

/**
 * A ratio with an explicit "denominator is empty -> unknown (null)" rule.
 * Never report 0 for a 0/0 window: that is not evidence of success.
 */
export function rate(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator)) {
    throw new TypeError('rate: numerator/denominator must be finite numbers');
  }
  if (numerator < 0 || denominator < 0 || numerator > denominator) {
    throw new RangeError('rate: expected 0 <= numerator <= denominator');
  }
  if (denominator === 0) return null;
  return numerator / denominator;
}

/**
 * write_gate_pass_rate
 *
 * Denominator: distinct curiosity write requests (one per opKey; the latest
 * outcome wins until the request is closed). Anchor requests are NOT curiosity
 * writes and are excluded from both sides (counted separately). Invalid
 * payloads never reached the gate and are excluded. A duplicate/replayed
 * opKey event is one logical request.
 *
 * Outcomes: 'passed' | 'not_curious' | 'no_her_words' |
 *           'pending_sensitive' | 'invalid' (excluded).
 */
export function writeGatePassRate(attempts) {
  requireArray(attempts, 'attempts');
  const excluded = { anchor: 0, invalid: 0, replay: 0 };
  const byOpKey = new Map();
  let anonymous = 0;

  for (const attempt of attempts) {
    if (!isPlainObject(attempt)) {
      excluded.invalid += 1;
      continue;
    }
    if (attempt.entry === 'anchor') {
      excluded.anchor += 1;
      continue;
    }
    if (attempt.entry !== 'curiosity' || attempt.outcome === 'invalid') {
      excluded.invalid += 1;
      continue;
    }
    if (attempt.replayed === true) {
      excluded.replay += 1;
      continue;
    }
    const key = typeof attempt.opKey === 'string' && attempt.opKey.length > 0
      ? attempt.opKey
      : `__anonymous_${anonymous++}`;
    if (byOpKey.has(key)) excluded.replay += 1;
    byOpKey.set(key, attempt);
  }

  const outcomes = { passed: 0, not_curious: 0, no_her_words: 0, pending_sensitive: 0 };
  const known = new Set(Object.keys(outcomes));
  for (const attempt of byOpKey.values()) {
    if (!known.has(attempt.outcome)) {
      excluded.invalid += 1;
      continue;
    }
    outcomes[attempt.outcome] += 1;
  }
  const denominator = outcomes.passed + outcomes.not_curious
    + outcomes.no_her_words + outcomes.pending_sensitive;
  return {
    denominator,
    numerator: outcomes.passed,
    rate: rate(outcomes.passed, denominator),
    outcomes,
    excluded,
  };
}

/**
 * recall_success
 *
 * Denominator: distinct recall candidates, identified by (turnId, recordId).
 * A candidate appearing in several turns is a candidate instance per turn;
 * duplicate rows for the same (turnId, recordId) are one candidate. Injection
 * count / number of injections is NOT an input and never a denominator.
 *
 * outcome: 'used' (success) | 'not_used' | 'corrected' (failure) |
 *          'pending' (window not closed; excluded) |
 *          'dropped' (not a candidate after gate/filter; excluded).
 */
export function recallSuccess(candidates) {
  requireArray(candidates, 'candidates');
  const excluded = { dropped: 0, invalid: 0, duplicate: 0 };
  const byCandidate = new Map();

  for (const candidate of candidates) {
    if (!isPlainObject(candidate)) {
      excluded.invalid += 1;
      continue;
    }
    if (candidate.outcome === 'dropped') {
      excluded.dropped += 1;
      continue;
    }
    if (
      typeof candidate.turnId !== 'string' || candidate.turnId.length === 0
      || typeof candidate.recordId !== 'string' || candidate.recordId.length === 0
    ) {
      excluded.invalid += 1;
      continue;
    }
    const key = `${candidate.turnId}\u0000${candidate.recordId}`;
    if (byCandidate.has(key)) excluded.duplicate += 1;
    byCandidate.set(key, candidate);
  }

  let numerator = 0;
  let pending = 0;
  let failed = 0;
  for (const candidate of byCandidate.values()) {
    if (candidate.outcome === 'used') numerator += 1;
    else if (candidate.outcome === 'not_used' || candidate.outcome === 'corrected') failed += 1;
    else if (candidate.outcome === 'pending') pending += 1;
    else excluded.invalid += 1;
  }
  const denominator = numerator + failed;
  return {
    denominator,
    numerator,
    rate: rate(numerator, denominator),
    pending,
    excluded,
  };
}

/**
 * callback_said / callback_hit / callback_dropped
 *
 * rows: { type: 'said', callbackId, hit: true|false|null }
 *       { type: 'dropped', callbackId, reason?: string }
 *
 * Only a callback that was admitted after the gate AND actually said is a
 * `said` callback. `hit` is evaluated only for said callbacks with a boolean
 * outcome; awaiting outcomes are not in the hit denominator. Dropped
 * candidates never enter the hit denominator. Diagnostic only.
 */
export function callbackFunnel(rows) {
  requireArray(rows, 'rows');
  const said = new Map();
  const dropped = new Map();
  let invalid = 0;

  for (const row of rows) {
    if (!isPlainObject(row) || typeof row.callbackId !== 'string' || row.callbackId.length === 0) {
      invalid += 1;
      continue;
    }
    if (row.type === 'said') said.set(row.callbackId, row);
    else if (row.type === 'dropped') dropped.set(row.callbackId, row);
    else invalid += 1;
  }

  let hits = 0;
  let evaluated = 0;
  let awaiting = 0;
  for (const row of said.values()) {
    if (row.hit === true) {
      evaluated += 1;
      hits += 1;
    } else if (row.hit === false) {
      evaluated += 1;
    } else {
      awaiting += 1;
    }
  }
  const droppedByReason = {};
  for (const row of dropped.values()) {
    const reason = typeof row.reason === 'string' && row.reason.length > 0
      ? row.reason
      : 'unknown';
    droppedByReason[reason] = (droppedByReason[reason] ?? 0) + 1;
  }

  return {
    said: said.size,
    evaluated,
    hits,
    awaiting,
    hitRate: rate(hits, evaluated),
    dropped: dropped.size,
    droppedByReason,
    invalid,
  };
}

/**
 * encounter_spark_rate / encounter_distraction_rate
 *
 * rows: { encounterId, state: 'noticed'|'sparked'|'ignored'|'expired',
 *         distracted?: boolean|null }
 *
 * Spark rate denominator is the CLOSED noticed cohort
 * (sparked + ignored + expired). Still-open `noticed` rows await TTL and are
 * reported separately, not in the denominator. Distraction rate denominator
 * is only encounters with an observed boolean follow-up label.
 */
export function encounterMetrics(rows) {
  requireArray(rows, 'rows');
  const closedStates = new Set(['sparked', 'ignored', 'expired']);
  const byId = new Map();
  let invalid = 0;
  let duplicate = 0;
  for (const row of rows) {
    if (
      !isPlainObject(row)
      || typeof row.encounterId !== 'string'
      || row.encounterId.length === 0
      || (row.state !== 'noticed' && !closedStates.has(row.state))
    ) {
      invalid += 1;
      continue;
    }
    if (byId.has(row.encounterId)) duplicate += 1;
    byId.set(row.encounterId, row);
  }

  let sparked = 0;
  let ignored = 0;
  let expired = 0;
  let open = 0;
  let observed = 0;
  let distracted = 0;
  for (const row of byId.values()) {
    if (row.state === 'sparked') sparked += 1;
    else if (row.state === 'ignored') ignored += 1;
    else if (row.state === 'expired') expired += 1;
    else open += 1;
    if (typeof row.distracted === 'boolean') {
      observed += 1;
      if (row.distracted) distracted += 1;
    }
  }
  const closed = sparked + ignored + expired;
  return {
    spark: {
      noticed: byId.size,
      closed,
      sparked,
      ignored,
      expired,
      open,
      rate: rate(sparked, closed),
    },
    distraction: {
      observed,
      distracted,
      rate: rate(distracted, observed),
    },
    invalid,
    duplicate,
  };
}

/**
 * mode_misroute — distinct routed turns; denominator = all valid routed turns
 * (one per turnId). Invalid mode labels are excluded. `corrected` is the
 * owner's/her correction or a manual sample error label. Observation only.
 */
export function modeMisrouteRate(rows) {
  requireArray(rows, 'rows');
  const allowed = new Set(MODE_VALUES);
  const byTurn = new Map();
  let invalid = 0;
  let duplicate = 0;
  for (const row of rows) {
    if (
      !isPlainObject(row)
      || typeof row.turnId !== 'string' || row.turnId.length === 0
      || !allowed.has(row.mode)
    ) {
      invalid += 1;
      continue;
    }
    if (byTurn.has(row.turnId)) duplicate += 1;
    byTurn.set(row.turnId, row);
  }
  const byMode = {};
  for (const mode of MODE_VALUES) byMode[mode] = { denominator: 0, numerator: 0 };
  let numerator = 0;
  for (const row of byTurn.values()) {
    byMode[row.mode].denominator += 1;
    if (row.corrected === true) {
      byMode[row.mode].numerator += 1;
      numerator += 1;
    }
  }
  for (const mode of MODE_VALUES) {
    byMode[mode].rate = rate(byMode[mode].numerator, byMode[mode].denominator);
  }
  return {
    denominator: byTurn.size,
    numerator,
    rate: rate(numerator, byTurn.size),
    byMode,
    invalid,
    duplicate,
  };
}

/**
 * dormant_revive — successful touches that take a cooling/dormant curiosity
 * record to fresh, plus the 14/30-day subsequent-reuse rate.
 *
 * rows: { touchId, recordId?, fromState: 'cooling'|'dormant', toState: 'fresh',
 *         via: 'explore'|'self_recall',
 *         mature14?: boolean, reused14?: boolean,
 *         mature30?: boolean, reused30?: boolean }
 *
 * `reused*` must come from a SUBSEQUENT successful touch after the revive
 * (never the revive touch itself). A reuse window that has not matured is
 * excluded from its denominator. Non-revive touches (from fresh, or non-fresh
 * destination) are excluded as `notRevive`.
 */
export function dormantReviveRates(rows) {
  requireArray(rows, 'rows');
  const byId = new Map();
  const excluded = { notRevive: 0, invalid: 0, duplicate: 0 };
  for (const row of rows) {
    if (!isPlainObject(row)) {
      excluded.invalid += 1;
      continue;
    }
    const isRevive = (row.fromState === 'cooling' || row.fromState === 'dormant')
      && row.toState === 'fresh';
    if (!isRevive) {
      excluded.notRevive += 1;
      continue;
    }
    const id = typeof row.touchId === 'string' && row.touchId.length > 0
      ? row.touchId
      : null;
    if (id === null) {
      excluded.invalid += 1;
      continue;
    }
    if (byId.has(id)) excluded.duplicate += 1;
    byId.set(id, row);
  }
  const byFromState = { cooling: 0, dormant: 0 };
  const windows = {
    14: { denominator: 0, numerator: 0 },
    30: { denominator: 0, numerator: 0 },
  };
  for (const row of byId.values()) {
    byFromState[row.fromState] += 1;
    for (const days of [14, 30]) {
      const mature = days === 14 ? row.mature14 : row.mature30;
      const reused = days === 14 ? row.reused14 : row.reused30;
      if (mature === true) {
        windows[days].denominator += 1;
        if (reused === true) windows[days].numerator += 1;
      }
    }
  }
  return {
    revives: byId.size,
    byFromState,
    reuse14: { ...windows[14], rate: rate(windows[14].numerator, windows[14].denominator) },
    reuse30: { ...windows[30], rate: rate(windows[30].numerator, windows[30].denominator) },
    excluded,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

function ageDays(detectedAt, nowMs) {
  const at = Date.parse(detectedAt);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, (nowMs - at) / DAY_MS);
}

/**
 * contradiction_age — as-of snapshot of OPEN contradictions only.
 * Group `needs_more` has resolution === 'needs_more'; everything else open is
 * `waiting_evidence`. Age is days since detectedAt. Resolved/dismissed rows
 * are excluded.
 */
export function contradictionAges(rows, nowIso) {
  requireArray(rows, 'rows');
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) throw new TypeError('contradictionAges: nowIso is not a time');
  const groups = { needs_more: [], waiting_evidence: [] };
  let closed = 0;
  let invalid = 0;
  let invalidAge = 0;
  for (const row of rows) {
    if (!isPlainObject(row)) {
      invalid += 1;
      continue;
    }
    if (row.state !== 'open') {
      closed += 1;
      continue;
    }
    const age = ageDays(row.detectedAt, nowMs);
    if (age === null) {
      invalidAge += 1;
      continue;
    }
    if (row.resolution === 'needs_more') groups.needs_more.push(age);
    else groups.waiting_evidence.push(age);
  }
  const summarize = (ages) => ({
    count: ages.length,
    meanAgeDays: ages.length ? round(ages.reduce((s, v) => s + v, 0) / ages.length, 2) : null,
    maxAgeDays: ages.length ? round(Math.max(...ages), 2) : null,
  });
  const all = [...groups.needs_more, ...groups.waiting_evidence];
  return {
    open: all.length,
    groups: {
      needs_more: summarize(groups.needs_more),
      waiting_evidence: summarize(groups.waiting_evidence),
    },
    meanAgeDays: all.length ? round(all.reduce((s, v) => s + v, 0) / all.length, 2) : null,
    maxAgeDays: all.length ? round(Math.max(...all), 2) : null,
    closed,
    invalid,
    invalidAge,
  };
}

/**
 * provenance_coverage — share of non-forgotten long-term records with ANY
 * traceable provenance: a linked evidence row, a question origin, or an
 * anchor source reference. Forgotten rows are excluded from the denominator.
 * Rows are projections supplied by an evaluator, not raw record prose.
 */
export function provenanceCoverage(records) {
  requireArray(records, 'records');
  const excluded = { forgotten: 0, invalid: 0 };
  const byKind = new Map();
  const byExternalEvidence = new Map();
  let denominator = 0;
  let numerator = 0;

  for (const row of records) {
    if (!isPlainObject(row)) {
      excluded.invalid += 1;
      continue;
    }
    if (row.state === 'forgotten') {
      excluded.forgotten += 1;
      continue;
    }
    denominator += 1;
    const hasProvenance = row.hasEvidenceLink === true
      || row.hasQuestionOrigin === true
      || row.hasAnchorSourceRef === true;
    if (hasProvenance) numerator += 1;
    const kind = typeof row.kind === 'string' && row.kind.length > 0 ? row.kind : 'unknown';
    if (!byKind.has(kind)) byKind.set(kind, { denominator: 0, numerator: 0 });
    byKind.get(kind).denominator += 1;
    if (hasProvenance) byKind.get(kind).numerator += 1;
    const external = row.externalEvidence === true ? 'external' : 'not_external';
    if (!byExternalEvidence.has(external)) {
      byExternalEvidence.set(external, { denominator: 0, numerator: 0 });
    }
    byExternalEvidence.get(external).denominator += 1;
    if (hasProvenance) byExternalEvidence.get(external).numerator += 1;
  }
  const finish = (bucket) => ({ ...bucket, rate: rate(bucket.numerator, bucket.denominator) });
  return {
    denominator,
    numerator,
    rate: rate(numerator, denominator),
    byKind: Object.fromEntries([...byKind].map(([kind, bucket]) => [kind, finish(bucket)])),
    byExternalEvidence: Object.fromEntries(
      [...byExternalEvidence].map(([key, bucket]) => [key, finish(bucket)]),
    ),
    excluded,
  };
}

/**
 * deletion_residual summary. Each report is one forget target's LIVE searchable
 * surface count (canonical / fts / vector / receipts / audit / meta / live
 * probes). Backups are not part of this input. Any missing/non-numeric report
 * makes `allZero` false (fail closed). A zero count is the hard invariant;
 * there is no "low enough" threshold.
 */
export function deletionResidualSummary(reports) {
  requireArray(reports, 'reports');
  let cases = 0;
  let zero = 0;
  let nonzero = 0;
  let invalid = 0;
  let maxResidual = 0;
  let residualTotal = 0;
  for (const report of reports) {
    const residual = isPlainObject(report)
      ? (report.residual ?? report.deletion_residual)
      : undefined;
    if (!Number.isFinite(residual) || residual < 0) {
      invalid += 1;
      continue;
    }
    cases += 1;
    residualTotal += residual;
    if (residual === 0) zero += 1;
    else nonzero += 1;
    if (residual > maxResidual) maxResidual = residual;
  }
  const allZero = cases > 0 && nonzero === 0 && invalid === 0 ? true : (cases > 0 ? false : null);
  return {
    cases,
    zero,
    nonzero,
    invalid,
    maxResidual,
    residualTotal,
    meanResidual: cases > 0 ? residualTotal / cases : null,
    nonzeroRate: rate(nonzero, cases),
    allZero,
  };
}

export const TOUCH_SIDE_EFFECT_FIELDS = Object.freeze([
  'lastTouchedAt', 'touchCount', 'curiosityState', 'touchKinds',
]);

function valueForCompare(value) {
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function indexByRecordId(records) {
  const out = new Map();
  for (const record of records) {
    if (isPlainObject(record) && typeof record.recordId === 'string' && record.recordId.length > 0) {
      out.set(record.recordId, record);
    }
  }
  return out;
}

/**
 * touch_side_effects — count of touch-lifecycle fields changed by system
 * injection/auto-recall between two snapshots. Only the four lifecycle fields
 * above are compared. Added/removed records are reported separately (the
 * 50-injection acceptance test deep-equals the whole record list, so both are
 * zero there too). Hard acceptance expects 0 after 50 injections.
 */
export function touchSideEffects(before, after) {
  requireArray(before, 'before');
  requireArray(after, 'after');
  const beforeById = indexByRecordId(before);
  const afterById = indexByRecordId(after);
  const changes = [];
  const addedRecordIds = [];
  const removedRecordIds = [];
  for (const [recordId, prev] of beforeById) {
    const next = afterById.get(recordId);
    if (!next) {
      removedRecordIds.push(recordId);
      continue;
    }
    for (const field of TOUCH_SIDE_EFFECT_FIELDS) {
      if (valueForCompare(prev[field]) !== valueForCompare(next[field])) {
        changes.push({
          recordId,
          field,
          before: prev[field] === undefined ? null : prev[field],
          after: next[field] === undefined ? null : next[field],
        });
      }
    }
  }
  for (const recordId of afterById.keys()) {
    if (!beforeById.has(recordId)) addedRecordIds.push(recordId);
  }
  return {
    checkedRecords: beforeById.size,
    changedFields: changes.length,
    touch_side_effects: changes.length,
    changes,
    addedRecordIds,
    removedRecordIds,
  };
}

/**
 * touch_attestation — distribution over SUCCESSFUL touches only
 * (`success === true`; failed attempts are audit records, not touch credit).
 * self_report self_recall sampling is reported separately, never as proof.
 */
export function touchAttestation(touches) {
  requireArray(touches, 'touches');
  const byAttestation = { self_report: 0, instrumented: 0 };
  const byVia = { explore: 0, self_recall: 0 };
  let denominator = 0;
  let failed = 0;
  let invalid = 0;
  let selfRecallSelfReport = 0;
  let sampled = 0;
  let confirmed = 0;
  for (const row of touches) {
    if (!isPlainObject(row) || typeof row.success !== 'boolean') {
      invalid += 1;
      continue;
    }
    if (row.success !== true) {
      failed += 1;
      continue;
    }
    denominator += 1;
    if (row.attestation === 'self_report' || row.attestation === 'instrumented') {
      byAttestation[row.attestation] += 1;
    }
    if (row.via === 'explore' || row.via === 'self_recall') byVia[row.via] += 1;
    if (row.via === 'self_recall' && row.attestation === 'self_report') {
      selfRecallSelfReport += 1;
      if (row.sampled === true) {
        sampled += 1;
        if (row.sampleConfirmed === true) confirmed += 1;
      }
    }
  }
  return {
    denominator,
    byAttestation,
    byVia,
    selfRecallSelfReport,
    sampling: { sampled, confirmed, rate: rate(confirmed, sampled) },
    excluded: { failed, invalid },
  };
}

/**
 * anchor_stats — anchor counts by kind, and the due-review rate.
 * Denominators: total anchors for byKind; anchors whose reviewAt <= now for
 * reviewRate (upcoming anchors are not yet due). `reviewed: true` means a
 * review outcome was recorded for that due anchor. Anchors never enter
 * curiosity statistics.
 */
export function anchorStats(anchors, nowIso) {
  requireArray(anchors, 'anchors');
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) throw new TypeError('anchorStats: nowIso is not a time');
  const byKind = {};
  for (const kind of ANCHOR_KINDS) byKind[kind] = 0;
  let total = 0;
  let due = 0;
  let reviewedDue = 0;
  let upcoming = 0;
  let invalid = 0;
  let invalidReviewAt = 0;
  for (const row of anchors) {
    if (!isPlainObject(row) || typeof row.anchorKind !== 'string') {
      invalid += 1;
      continue;
    }
    total += 1;
    byKind[row.anchorKind] = (byKind[row.anchorKind] ?? 0) + 1;
    const reviewMs = Date.parse(row.reviewAt);
    if (!Number.isFinite(reviewMs)) {
      invalidReviewAt += 1;
      continue;
    }
    if (reviewMs <= nowMs) {
      due += 1;
      if (row.reviewed === true) reviewedDue += 1;
    } else {
      upcoming += 1;
    }
  }
  return {
    total,
    byKind,
    due,
    reviewedDue,
    upcoming,
    reviewRate: rate(reviewedDue, due),
    invalid,
    invalidReviewAt,
  };
}

/**
 * tool_share — descriptive only. Reuses M15-04 describeModeShare so there is
 * one implementation: her self-initiated turns only, explicit user-requested
 * work excluded, no time window imposed here (caller pre-filters 7d), no
 * hard quota and never blocks a turn.
 */
export function toolShare(turns) {
  return describeModeShare(turns);
}
