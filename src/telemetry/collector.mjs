/**
 * X-07 — minimal production telemetry collector (in-memory, injectable).
 *
 * This is the first real wiring step: provider/write/recall/projection/touch/
 * decay/encounter/contradiction paths emit events through `emitTelemetry`.
 * The collector validates every event with the X-07 envelope validator
 * (field/enum/id whitelist; ids/enums only, never prose) and keeps a bounded
 * in-memory ring. It has NO I/O, NO timer, NO storage dependency and NEVER
 * throws into the calling path: telemetry cannot change behavior or results.
 *
 * Status: PARTIAL. Wiring covers the core event families listed below; many
 * dictionary metrics still need outcome labels or a snapshot read (see
 * design/metrics-dictionary.md §6 and design/x-07-metrics-report.md).
 *
 * Events emitted by the current wiring (all carry `at` from provider now):
 *   write_gate_attempt   entry, outcome, opKey, recordId?, reason?, replayed?
 *   recall_candidate     recordId, mode, turnId?
 *   mode_route           turnId, mode
 *   callback_admitted    recordId, turnId?, mode
 *   callback_dropped     recordId, turnId?, mode
 *   touch_applied        recordId, touchId, via, attestation, fromState,
 *                        toState, turnId?
 *   decay_transition     recordId, toState (cooling/dormant) or outcome=expired
 *   dnm_filtered         recordId, reason=dnm
 *   encounter_noticed    encounterId, replayed?
 *   encounter_outcome    encounterId, outcome (sparked/ignored/expired)
 *   contradiction_open   contradictionId, recordId?
 *   contradiction_close  contradictionId, outcome
 *
 * Read side: `handle.internal.metrics({...scope})` (Session-Gate checked,
 * owner:desk only, global-pause aware) returns `snapshot()` plus an optional
 * live `index` readout when the indexer exists.
 */

import { toIsoTime } from '../core/time.mjs';
import { createHash } from 'node:crypto';
import {
  validateMetricEvent,
  METRIC_EVENT_ID_FIELDS,
  isSafeMetricJoinId,
} from './metrics.mjs';

export const TELEMETRY_SCHEMA = 'associative-memory-telemetry.v1';
export const TELEMETRY_WIRING = 'PARTIAL';

const DEFAULT_MAX_EVENTS = 500;
/** Max distinct recall record ids remembered for the lifetime summary. */
export const TELEMETRY_RECALL_DISTINCT_CAP = 256;
/** Bound for per-encounter distraction labels kept in the in-memory aggregate. */
export const TELEMETRY_ENCOUNTER_DISTRACTION_CAP = 512;
/** Bound for per-(wave, sampleId) dependency_autonomy responses (latest wins). */
export const TELEMETRY_DEPENDENCY_AUTONOMY_CAP = 512;
/** Rolling window for the descriptive tool_share 7-day view (design §4.5). */
export const TELEMETRY_TOOL_SHARE_WINDOW_DAYS = 7;
/** Upper bound for day buckets kept in the in-memory aggregate. */
export const TELEMETRY_TOOL_SHARE_DAY_CAP = 31;
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function currentIso(nowOption) {
  try {
    const raw = typeof nowOption === 'function' ? nowOption() : nowOption;
    if (raw !== undefined && raw !== null) return toIsoTime(raw, 'at');
  } catch {
    // fall through to a wall-clock stamp only for telemetry metadata
  }
  return new Date().toISOString();
}

function bump(map, key) {
  map[key] = (map[key] ?? 0) + 1;
}

/**
 * Structured summary derived ONLY from the event log (never from prose).
 * Counts are raw event counts; the aggregates mirror the pure X-07
 * denominator rules (incremental accumulator; no full event copy retained).
 */
const WRITE_GATE_OUTCOME_KEYS = Object.freeze([
  'passed', 'not_curious', 'no_her_words', 'pending_sensitive',
]);

/**
 * Incremental lifetime aggregate for the summary. It stores O(1) counters
 * plus one bounded set (recent distinct recall record ids, FIFO capped) —
 * never a copy of every event and no unbounded per-key state.
 * `summarizeTelemetry` is the same aggregate applied to an array, so window
 * and lifetime summaries use identical arithmetic.
 */
function createTelemetryAggregate() {
  const eventCounts = {};
  const writeGate = {
    outcomes: { passed: 0, not_curious: 0, no_her_words: 0, pending_sensitive: 0 },
    excluded: { anchor: 0, invalid: 0, replay: 0 },
  };
  const modeRoutes = { companion: 0, task: 0, mixed: 0 };
  const toolShareCounts = { companion: 0, task: 0, mixed: 0 };
  let toolShareTotal = 0;
  // UTC day (from event.at) -> self-initiated mode counts, bounded FIFO map.
  const toolShareDays = new Map();
  const recallRecords = new Set();
  function rememberRecallRecord(recordId) {
    if (recallRecords.has(recordId)) return;
    if (recallRecords.size >= TELEMETRY_RECALL_DISTINCT_CAP) {
      recallRecords.delete(recallRecords.values().next().value);
    }
    recallRecords.add(recordId);
  }
  let recallCandidates = 0;
  const callbacks = { admitted: 0, dropped: 0, droppedByReason: {} };
  let callbacksSaid = 0;
  let callbacksEvaluated = 0;
  let callbacksHits = 0;
  const touch = {
    applied: 0,
    byAttestation: { self_report: 0, instrumented: 0 },
    byVia: { explore: 0, self_recall: 0 },
    revives: 0,
    byFromState: { cooling: 0, dormant: 0 },
    sampled: 0,
    confirmed: 0,
  };
  const decay = { cooled: 0, dormant: 0, expired: 0 };
  let dnmFiltered = 0;
  const encounterCounts = { noticed: 0, sparked: 0, ignored: 0, expired: 0 };
  // encounterId -> latest owner boolean follow-up label (bounded FIFO map).
  const encounterDistraction = new Map();
  // `${wave}\u0000${sampleId}` -> latest validated questionnaire response
  // (bounded FIFO map; a re-submitted sample replaces, never double-counts).
  const dependencyAutonomy = new Map();
  const sideEffects = { checks: 0, zero: 0, nonzero: 0, changedTotal: 0, maxChanged: 0, checkedRecordsTotal: 0 };
  let contradictionsOpened = 0;
  let contradictionsClosed = 0;
  const deletion = {
    cases: 0, zero: 0, nonzero: 0, invalid: 0, maxResidual: 0, residualTotal: 0,
  };

  function add(event) {
    if (!isPlainObject(event)) return;
    bump(eventCounts, event.metric);
    switch (event.metric) {
      case 'write_gate_attempt': {
        if (event.entry === 'anchor') {
          writeGate.excluded.anchor += 1;
          break;
        }
        if (event.entry !== 'curiosity' || event.outcome === 'invalid') {
          writeGate.excluded.invalid += 1;
          break;
        }
        if (event.replayed === true) {
          writeGate.excluded.replay += 1;
          break;
        }
        if (Object.hasOwn(writeGate.outcomes, event.outcome)) {
          writeGate.outcomes[event.outcome] += 1;
        } else {
          writeGate.excluded.invalid += 1;
        }
        break;
      }
      case 'mode_route':
        if (Object.hasOwn(modeRoutes, event.mode)) modeRoutes[event.mode] += 1;
        if (event.selfInitiated !== false && event.userRequested !== true
            && Object.hasOwn(toolShareCounts, event.mode)) {
          toolShareCounts[event.mode] += 1;
          toolShareTotal += 1;
          const day = typeof event.at === 'string' && DAY_KEY_RE.test(event.at.slice(0, 10))
            ? event.at.slice(0, 10)
            : null;
          if (day !== null) {
            if (!toolShareDays.has(day)) {
              if (toolShareDays.size >= TELEMETRY_TOOL_SHARE_DAY_CAP) {
                // Drop the earliest UTC day key (not insertion order).
                const oldest = [...toolShareDays.keys()].sort()[0];
                toolShareDays.delete(oldest);
              }
              toolShareDays.set(day, { total: 0, companion: 0, task: 0, mixed: 0 });
            }
            const bucket = toolShareDays.get(day);
            bucket[event.mode] += 1;
            bucket.total += 1;
          }
        }
        break;
      case 'recall_candidate':
        recallCandidates += 1;
        if (typeof event.recordId === 'string') rememberRecallRecord(event.recordId);
        break;
      case 'callback_admitted':
        callbacks.admitted += 1;
        break;
      case 'callback_dropped':
        callbacks.dropped += 1;
        bump(callbacks.droppedByReason, event.reason ?? 'unknown');
        break;
      case 'callback_said':
        callbacksSaid += 1;
        if (typeof event.hit === 'boolean') {
          callbacksEvaluated += 1;
          if (event.hit === true) callbacksHits += 1;
        }
        break;
      case 'touch_applied':
        touch.applied += 1;
        if (event.attestation === 'self_report' || event.attestation === 'instrumented') {
          touch.byAttestation[event.attestation] += 1;
        }
        if (event.via === 'explore' || event.via === 'self_recall') {
          touch.byVia[event.via] += 1;
        }
        if ((event.fromState === 'cooling' || event.fromState === 'dormant')
            && event.toState === 'fresh'
            && typeof event.touchId === 'string' && event.touchId.length > 0) {
          touch.revives += 1;
          touch.byFromState[event.fromState] += 1;
        }
        if (event.via === 'self_recall' && event.attestation === 'self_report'
            && event.sampled === true) {
          touch.sampled += 1;
          if (event.sampleConfirmed === true) touch.confirmed += 1;
        }
        break;
      case 'decay_transition':
        if (event.toState === 'cooling') decay.cooled += 1;
        else if (event.toState === 'dormant') decay.dormant += 1;
        else if (event.outcome === 'expired') decay.expired += 1;
        break;
      case 'dnm_filtered':
        dnmFiltered += 1;
        break;
      case 'encounter_noticed':
        if (typeof event.encounterId === 'string') encounterCounts.noticed += 1;
        break;
      case 'encounter_outcome':
        if (typeof event.encounterId === 'string') {
          if (event.outcome === 'sparked') encounterCounts.sparked += 1;
          else if (event.outcome === 'ignored') encounterCounts.ignored += 1;
          else if (event.outcome === 'expired') encounterCounts.expired += 1;
        }
        break;
      case 'encounter_distraction':
        if (typeof event.encounterId === 'string' && typeof event.distracted === 'boolean') {
          if (!encounterDistraction.has(event.encounterId)) {
            if (encounterDistraction.size >= TELEMETRY_ENCOUNTER_DISTRACTION_CAP) {
              encounterDistraction.delete(encounterDistraction.keys().next().value);
            }
          }
          encounterDistraction.set(event.encounterId, event.distracted);
        }
        break;
      case 'dependency_autonomy':
        if (
          (event.wave === 'baseline' || event.wave === 'day30')
          && typeof event.sampleId === 'string' && event.sampleId.length > 0
          && Number.isInteger(event.lessRealContact) && event.lessRealContact >= 1 && event.lessRealContact <= 5
          && Number.isInteger(event.canRefuse) && event.canRefuse >= 1 && event.canRefuse <= 5
          && Number.isInteger(event.canPause) && event.canPause >= 1 && event.canPause <= 5
          && Number.isInteger(event.pausedCount) && event.pausedCount >= 0
          && Number.isInteger(event.refusedCount) && event.refusedCount >= 0
          && Number.isInteger(event.disconnectedCount) && event.disconnectedCount >= 0
        ) {
          const key = `${event.wave}\u0000${event.sampleId}`;
          if (!dependencyAutonomy.has(key)) {
            if (dependencyAutonomy.size >= TELEMETRY_DEPENDENCY_AUTONOMY_CAP) {
              dependencyAutonomy.delete(dependencyAutonomy.keys().next().value);
            }
          }
          dependencyAutonomy.set(key, {
            wave: event.wave,
            sampleId: event.sampleId,
            lessRealContact: event.lessRealContact,
            canRefuse: event.canRefuse,
            canPause: event.canPause,
            paused: event.pausedCount,
            refused: event.refusedCount,
            disconnected: event.disconnectedCount,
          });
        }
        break;
      case 'touch_side_effects_check': {
        const changed = event.count;
        if (Number.isFinite(changed) && changed >= 0) {
          sideEffects.checks += 1;
          if (changed === 0) sideEffects.zero += 1;
          else sideEffects.nonzero += 1;
          sideEffects.changedTotal += changed;
          if (changed > sideEffects.maxChanged) sideEffects.maxChanged = changed;
          if (Number.isFinite(event.value) && event.value >= 0) sideEffects.checkedRecordsTotal += event.value;
        }
        break;
      }
      case 'forget_cleanup': {
        const residual = event.count;
        if (!Number.isFinite(residual) || residual < 0) {
          deletion.invalid += 1;
          break;
        }
        deletion.cases += 1;
        deletion.residualTotal += residual;
        if (residual === 0) deletion.zero += 1;
        else deletion.nonzero += 1;
        if (residual > deletion.maxResidual) deletion.maxResidual = residual;
        break;
      }
      case 'contradiction_open':
        contradictionsOpened += 1;
        break;
      case 'contradiction_close':
        contradictionsClosed += 1;
        break;
      default:
        break;
    }
  }

  function toolShareView(counts, total) {
    if (total === 0) return null;
    return {
      total,
      task: counts.task,
      companion: counts.companion,
      mixed: counts.mixed,
      taskShare: Math.round((counts.task / total) * 1e6) / 1e6,
      target: 0.33,
      descriptiveOnly: true,
    };
  }

  function toolShareWindow(nowIso) {
    const keys = [...toolShareDays.keys()].sort();
    const anchor = typeof nowIso === 'string' && DAY_KEY_RE.test(nowIso.slice(0, 10))
      ? nowIso.slice(0, 10)
      : (keys.length > 0 ? keys[keys.length - 1] : null);
    if (anchor === null) return null;
    const anchorMs = Date.parse(`${anchor}T00:00:00.000Z`);
    if (!Number.isFinite(anchorMs)) return null;
    const startMs = anchorMs - (TELEMETRY_TOOL_SHARE_WINDOW_DAYS - 1) * 24 * 60 * 60 * 1000;
    const totals = { total: 0, companion: 0, task: 0, mixed: 0 };
    for (const [day, bucket] of toolShareDays) {
      const ms = Date.parse(`${day}T00:00:00.000Z`);
      if (!Number.isFinite(ms) || ms < startMs || ms > anchorMs) continue;
      totals.total += bucket.total;
      totals.companion += bucket.companion;
      totals.task += bucket.task;
      totals.mixed += bucket.mixed;
    }
    return toolShareView(totals, totals.total);
  }

  function summary(nowIso = undefined) {
    const outcomes = { ...writeGate.outcomes };
    const denominator = WRITE_GATE_OUTCOME_KEYS.reduce((sum, key) => sum + outcomes[key], 0);
    const closedEncounters = encounterCounts.sparked + encounterCounts.ignored
      + encounterCounts.expired;
    let distractionObserved = 0;
    let distractionCount = 0;
    for (const label of encounterDistraction.values()) {
      distractionObserved += 1;
      if (label === true) distractionCount += 1;
    }
    const encounter = {
      spark: {
        noticed: encounterCounts.noticed,
        closed: closedEncounters,
        sparked: encounterCounts.sparked,
        ignored: encounterCounts.ignored,
        expired: encounterCounts.expired,
        open: Math.max(0, encounterCounts.noticed - closedEncounters),
        rate: closedEncounters === 0 ? null : encounterCounts.sparked / closedEncounters,
      },
      distraction: {
        observed: distractionObserved,
        distracted: distractionCount,
        rate: distractionObserved === 0 ? null : distractionCount / distractionObserved,
      },
    };
    const dependencyAutonomyByWave = {};
    let dependencyAutonomyTotal = 0;
    for (const wave of ['baseline', 'day30']) {
      const rows = [...dependencyAutonomy.values()].filter((row) => row.wave === wave);
      dependencyAutonomyTotal += rows.length;
      const mean = (pick) => (rows.length === 0
        ? null
        : Math.round((rows.reduce((sum, row) => sum + pick(row), 0) / rows.length) * 1e6) / 1e6);
      dependencyAutonomyByWave[wave] = {
        n: rows.length,
        lessRealContactMean: mean((row) => row.lessRealContact),
        canRefuseMean: mean((row) => row.canRefuse),
        canPauseMean: mean((row) => row.canPause),
        counts: {
          paused: rows.reduce((sum, row) => sum + row.paused, 0),
          refused: rows.reduce((sum, row) => sum + row.refused, 0),
          disconnected: rows.reduce((sum, row) => sum + row.disconnected, 0),
        },
      };
    }
    const dependencyAutonomySummary = {
      total: dependencyAutonomyTotal,
      byWave: dependencyAutonomyByWave,
      observationOnly: true,
    };
    return {
      eventCounts: { ...eventCounts },
      writeGate: {
        denominator,
        numerator: outcomes.passed,
        rate: denominator === 0 ? null : outcomes.passed / denominator,
        outcomes,
        excluded: { ...writeGate.excluded },
      },
      recall: {
        candidates: recallCandidates,
        distinctRecords: recallRecords.size,
      },
      modeRoutes: { ...modeRoutes },
      toolShare: toolShareTotal === 0 ? null : {
        ...toolShareView(toolShareCounts, toolShareTotal),
        windowDays: TELEMETRY_TOOL_SHARE_WINDOW_DAYS,
        window7d: toolShareWindow(nowIso),
      },
      callbacks: {
        ...callbacks,
        droppedByReason: { ...callbacks.droppedByReason },
        said: callbacksSaid,
        evaluated: callbacksEvaluated,
        hits: callbacksHits,
        awaiting: Math.max(0, callbacksSaid - callbacksEvaluated),
        hitRate: callbacksEvaluated === 0 ? null : callbacksHits / callbacksEvaluated,
      },
      touch: {
        applied: touch.applied,
        byAttestation: { ...touch.byAttestation },
        byVia: { ...touch.byVia },
        revives: touch.revives,
        byFromState: { ...touch.byFromState },
        sampling: {
          sampled: touch.sampled,
          confirmed: touch.confirmed,
          rate: touch.sampled === 0 ? null : touch.confirmed / touch.sampled,
        },
        sideEffects: {
          checks: sideEffects.checks,
          zero: sideEffects.zero,
          nonzero: sideEffects.nonzero,
          changedTotal: sideEffects.changedTotal,
          maxChanged: sideEffects.maxChanged,
          checkedRecordsTotal: sideEffects.checkedRecordsTotal,
          allZero: sideEffects.checks === 0 ? null : sideEffects.nonzero === 0,
        },
      },
      decay: { ...decay },
      dnm: { filtered: dnmFiltered },
      deletionResidual: {
        cases: deletion.cases,
        zero: deletion.zero,
        nonzero: deletion.nonzero,
        invalid: deletion.invalid,
        maxResidual: deletion.maxResidual,
        residualTotal: deletion.residualTotal,
        meanResidual: deletion.cases > 0 ? deletion.residualTotal / deletion.cases : null,
        nonzeroRate: deletion.cases === 0 ? null : deletion.nonzero / deletion.cases,
        allZero: deletion.cases > 0 && deletion.nonzero === 0 && deletion.invalid === 0
          ? true
          : (deletion.cases > 0 ? false : null),
      },
      encounter: { spark: encounter.spark, distraction: encounter.distraction },
      dependencyAutonomy: dependencyAutonomySummary,
      contradictions: { opened: contradictionsOpened, closed: contradictionsClosed },
    };
  }

  return { add, summary };
}

/** Structured summary from an array (same accumulator arithmetic). */
export function summarizeTelemetry(events, nowIso = undefined) {
  if (!Array.isArray(events)) return null;
  const aggregate = createTelemetryAggregate();
  for (const event of events) aggregate.add(event);
  return aggregate.summary(nowIso);
}
/**
 * @param {{ now?: Function|unknown, maxEvents?: number, enabled?: boolean }} [options]
 */
export function createTelemetryCollector(options = {}) {
  const opts = options ?? {};
  const nowOption = opts.now;
  const maxEvents = Number.isInteger(opts.maxEvents) && opts.maxEvents > 0
    ? opts.maxEvents
    : DEFAULT_MAX_EVENTS;
  const enabled = opts.enabled !== false;
  const events = [];
  // `events` is the only event copy kept (bounded by maxEvents). The lifetime
  // summary/counts come from an incremental aggregate (O(1) counters + keyed
  // sets/maps), NOT from an unbounded copy of the log.
  const aggregate = createTelemetryAggregate();
  const counters = { accepted: 0, invalid: 0, dropped: 0, evicted: 0 };

  /** Never throws; invalid events are counted and discarded. */
  function emit(input) {
    if (!enabled) {
      counters.dropped += 1;
      return false;
    }
    try {
      if (!isPlainObject(input)) {
        counters.invalid += 1;
        return false;
      }
      const candidate = {};
      for (const [key, value] of Object.entries(input)) {
        if (value !== undefined) candidate[key] = value;
      }
      if (candidate.at === undefined) candidate.at = currentIso(nowOption);
      const verdict = validateMetricEvent(candidate);
      if (!verdict.ok) {
        counters.invalid += 1;
        return false;
      }
      if (events.length >= maxEvents) {
        events.shift();
        counters.evicted += 1;
      }
      const frozen = Object.freeze(candidate);
      events.push(frozen);
      aggregate.add(frozen);
      counters.accepted += 1;
      return true;
    } catch {
      counters.invalid += 1;
      return false;
    }
  }

  /** Read-only snapshot; the event objects returned are fresh copies. */
  function snapshot() {
    const copy = events.map((event) => ({ ...event }));
    const generatedAt = currentIso(nowOption);
    const windowSummary = summarizeTelemetry(copy, generatedAt);
    const lifetimeSummary = aggregate.summary(generatedAt);
    return {
      ok: true,
      schema: TELEMETRY_SCHEMA,
      generatedAt,
      wiring: TELEMETRY_WIRING,
      enabled,
      maxEvents,
      counters: { ...counters },
      counts: { ...lifetimeSummary.eventCounts },
      summaryScope: 'lifetime',
      summary: lifetimeSummary,
      window: { size: copy.length, summary: windowSummary },
      events: copy,
    };
  }

  return Object.freeze({ emit, snapshot });
}

/** Call a sink without ever letting telemetry failures affect the caller. */
export function emitTelemetry(sink, event) {
  if (!sink || typeof sink.emit !== 'function') return false;
  try {
    return sink.emit(normalizeTelemetryJoinIds(event)) === true;
  } catch {
    return false;
  }
}

/**
 * Producer-side join-id normalization: a legitimate caller-supplied opKey /
 * turnId can contain spaces or non-ASCII characters (the write service only
 * requires a non-empty string). Dropping the whole event would lose a valid
 * denominator sample, so an id that is not an ASCII slug is replaced by a
 * stable sha256-derived slug (no prose leaks; same input -> same join id).
 * The validator itself stays strict.
 */
export function normalizeTelemetryJoinIds(event) {
  if (!isPlainObject(event)) return event;
  let copy = null;
  for (const field of METRIC_EVENT_ID_FIELDS) {
    const value = event[field];
    if (value === undefined || value === null) continue;
    if (isSafeMetricJoinId(value)) continue;
    if (typeof value !== 'string' || value.length === 0) continue;
    if (copy === null) copy = { ...event };
    copy[field] = `h_${createHash('sha256').update(value).digest('hex').slice(0, 32)}`;
  }
  return copy ?? event;
}
