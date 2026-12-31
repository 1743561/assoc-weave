/**
 * M15-06 — Encounter Inbox / record_encounter / TTL sweep (owner:desk local
 * layer).
 *
 * Design v1.1 §4.6 / §6 (architecture §F):
 *   - `record_encounter` stores ONLY an Encounter row: state=noticed,
 *     ttlAt = provider now + ttlMs (default 24h; never occurredAt + 24h), sourceKind must be
 *     one of the five declared values. It performs no search, writes no
 *     MemoryRecord / Evidence / Touch, and its text is an untrusted cue only
 *     (contextSnippet is never promoted to Evidence here).
 *   - State machine: noticed -> sparked / ignored / expired. `spark` requires
 *     her `curious === true` AND non-blank `herWords`; it delegates the
 *     actual question creation to the M1-04 `writeService.openQuestion` with
 *     origin='encounter' and originRef=encounterId (which also marks the
 *     Encounter sparked in the same transaction).
 *   - Daily cap: at most ONE encounter-origin new question per UTC day. The
 *     single gate is in writeService.openQuestion (via the shared
 *     encounter-limit helper) so EVERY origin='encounter' entry — spark,
 *     writeService.openQuestion, handle.write / internal open_question — is
 *     refused on the same UTC day. This service has no separate quota.
 *   - TTL sweep: noticed encounters whose ttlAt <= now become expired. It
 *     never touches sparked/ignored encounters and never creates a long-term
 *     object or a Touch.
 *
 * API:
 *   createEncounterService({ store|repository, writeService, now?, newId?,
 *                            policyVersion?, ttlMs? })
 *     -> { recordEncounter, record_encounter, sparkEncounter, spark,
 *          spark_encounter, ignoreEncounter, ignore, sweepExpired, sweep,
 *          expireDue, ttlMs, policyVersion }
 *
 *   recordEncounter({ opKey, sourceKind, sourceRef, observedCue,
 *                     contextSnippet?, occurredAt?, entityKeys?,
 *                     noveltySignal? })
 *     -> { ok:true, encounter, encounterId, replayed }
 *      | { ok:false, code, detail?, replayed:false }
 *
 *   sparkEncounter({ opKey, encounterId, curious, herWords, whyNow, gap,
 *                    whyInteresting?, text?, fromEventIds? })
 *     -> { ok:true, encounter, encounterId, question, questionId,
 *          interestId, interest, deduped, replayed }
 *      | { ok:false, code, detail?, encounterId?, encounter?, replayed }
 *
 *   ignoreEncounter({ opKey, encounterId })
 *     -> { ok:true, encounter, encounterId, replayed }
 *      | { ok:false, code, detail?, encounterId?, encounter?, replayed }
 *
 *   sweepExpired({ now?, opKey? } | Time)
 *     -> { ok:true, expired:Id[], skipped:Id[], errors, scanned, replayed }
 *      | { ok:false, code, detail, expired:[], skipped:[], errors:[],
 *          scanned:0, replayed:false }
 *
 * All writes are enclosed by `store.executeOperation` (same transaction as
 * their audit rows and state updates). The opKey receipt contains ids / codes
 * / flags only; the public result is re-hydrated from canonical rows after
 * the commit (first call and replay alike). Same opKey + same payload replays;
 * same opKey with a different payload -> STALE. A completely no-op TTL sweep
 * rolls its placeholder back and writes no aw_idempotency row (the same rule
 * as M15-01's curiosity_decay).
 *
 * The service never searches (there is no search/index dependency at all), never
 * writes aw_record / aw_evidence / aw_touch / aw_inquiry, and never touches an
 * existing record's lastTouchedAt / curiosityState / touchCount.
 *
 * Clock note: `now` is the provider clock (injectable). The same clock must be
 * passed to the writeService so its open_question createdAt uses the same
 * provider now for the daily window and TTL comparison; the provider wiring
 * does exactly that (one opts.now for both services).
 */

import { createHash, randomUUID } from 'node:crypto';

import { ENCOUNTER_STATE, ENCOUNTER_TTL_MS, POLICY_VERSION } from '../core/constants.mjs';
import {
  ENCOUNTER_CODES,
  createEncounter,
  sparkEncounter as sparkEncounterRule,
} from '../core/encounter.mjs';
import { MemoryRuleError } from '../core/errors.mjs';
import { stableStringify } from '../core/idempotency.mjs';
import { toEpochMs, toIsoTime } from '../core/time.mjs';
import { ENCOUNTER_SPARKED_AUDIT } from './encounter-limit.mjs';

export const RECORD_ENCOUNTER_METHOD = 'record_encounter';
export const ENCOUNTER_SPARK_METHOD = 'encounter_spark';
export const ENCOUNTER_IGNORE_METHOD = 'encounter_ignore';
export const ENCOUNTER_TTL_SWEEP_METHOD = 'encounter_ttl_sweep';

/** Extra code returned by the daily cap (not a core sparkEncounter code). */
export const ENCOUNTER_SERVICE_CODES = Object.freeze({
  INVALID: 'INVALID',
  NOT_CURIOUS: ENCOUNTER_CODES.NOT_CURIOUS,
  NO_HER_WORDS: ENCOUNTER_CODES.NO_HER_WORDS,
  QUESTION_ID_REQUIRED: ENCOUNTER_CODES.QUESTION_ID_REQUIRED,
  EXPIRED: ENCOUNTER_CODES.EXPIRED,
  NOT_NOTICED: ENCOUNTER_CODES.NOT_NOTICED,
  DAILY_LIMIT: 'DAILY_LIMIT',
  STALE: 'STALE',
  UNAVAILABLE: 'UNAVAILABLE',
});

/** Audit actions written by this service (ids / enums / codes only). */
export const ENCOUNTER_SERVICE_AUDIT = Object.freeze({
  NOTICED: 'encounter_noticed',
  SPARKED: ENCOUNTER_SPARKED_AUDIT,
  REJECTED: 'encounter_spark_rejected',
  IGNORED: 'encounter_ignored',
  EXPIRED: 'encounter_expired',
});

const PASSTHROUGH_ERROR_CODES = new Set(['INVALID', 'STALE', 'UNAVAILABLE']);
const SPARK_DETAIL = Object.freeze({
  NOT_CURIOUS: 'curious must be true to spark an encounter',
  NO_HER_WORDS: 'herWords must be a non-blank string to spark an encounter',
  EXPIRED: 'encounter TTL has passed',
  NOT_NOTICED: 'only a noticed encounter can be sparked',
  DAILY_LIMIT: 'the daily encounter-question limit (1 per UTC day) is used up',
  INVALID: 'invalid encounter spark request',
  UNAVAILABLE: 'encounter spark is unavailable',
});

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isThenable(value) {
  return (
    value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function'
  );
}

function sha256(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function payloadOf(request) {
  const { opKey: _opKey, ...payload } = request;
  return payload;
}

function failure(code, detail) {
  return {
    ok: false,
    code,
    ...(detail === undefined ? {} : { detail }),
    replayed: false,
  };
}

function sweepFailure(code, detail) {
  return {
    ok: false,
    code,
    ...(detail === undefined ? {} : { detail }),
    expired: [],
    skipped: [],
    errors: [],
    scanned: 0,
    replayed: false,
  };
}

/** Receipt summariser for the sweep: ids/codes/numbers only, never wording. */
function summarizeSweepReceipt(result) {
  return {
    ok: true,
    expired: Array.isArray(result?.expired) ? [...result.expired] : [],
    skipped: Array.isArray(result?.skipped) ? [...result.skipped] : [],
    errors: Array.isArray(result?.errors)
      ? result.errors.map((entry) => ({
        encounterId: entry?.encounterId,
        code: entry?.code,
        ...(entry?.field === undefined ? {} : { field: entry.field }),
      }))
      : [],
    scanned: Number.isFinite(result?.scanned) ? result.scanned : 0,
  };
}

class NoChangeRollback extends Error {
  constructor(result) {
    super('encounter TTL sweep made no state change');
    this.name = 'NoChangeRollback';
    this.result = result;
  }
}

function withEncounterAlias(question) {
  if (question === null || question === undefined) return question;
  if (question.origin !== 'encounter') return question;
  return { ...question, originEncounterId: question.originRef ?? null };
}

/**
 * @param {{
 *   store?: object,
 *   repository?: object,
 *   writeService: object,
 *   now?: unknown | (() => unknown),
 *   newId?: (prefix: string) => string,
 *   policyVersion?: string,
 *   ttlMs?: number,
 * }} options
 */
export function createEncounterService(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError('createEncounterService requires an options object');
  }
  const store = hasOwn(options, 'store') ? options.store : options.repository;
  if (
    !store
    || typeof store !== 'object'
    || typeof store.executeOperation !== 'function'
    || typeof store.getEncounter !== 'function'
    || typeof store.updateEncounter !== 'function'
    || typeof store.insertAudit !== 'function'
  ) {
    throw new TypeError(
      'createEncounterService: store must expose executeOperation, getEncounter, updateEncounter and insertAudit',
    );
  }
  const writeService = options.writeService;
  if (!writeService || typeof writeService.openQuestion !== 'function') {
    throw new TypeError('createEncounterService: writeService with openQuestion() is required');
  }
  if (options.newId !== undefined && typeof options.newId !== 'function') {
    throw new TypeError('createEncounterService: newId must be a function');
  }
  const ttlMs = options.ttlMs === undefined ? ENCOUNTER_TTL_MS : options.ttlMs;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new TypeError('createEncounterService: ttlMs must be a positive finite number');
  }

  const idFactory = options.newId ?? ((prefix) => `${prefix}_${randomUUID()}`);
  const nowOption = options.now;
  const policyVersion = options.policyVersion ?? POLICY_VERSION;

  function nowIso() {
    let value = typeof nowOption === 'function' ? nowOption() : nowOption;
    if (value === undefined) value = new Date();
    return toIsoTime(value, 'now');
  }

  function resolveNow(requestNow) {
    if (requestNow === undefined) return nowIso();
    return toIsoTime(requestNow, 'now');
  }

  function nextId(prefix) {
    const id = idFactory(prefix);
    if (!isNonEmptyString(id)) {
      throw new MemoryRuleError('INVALID', `newId(${JSON.stringify(prefix)}) returned an empty id`);
    }
    return id;
  }

  function auditRow({ at, actor, action, objectId, note = null }) {
    return {
      id: nextId('audit'),
      at,
      actor,
      action,
      objectType: 'aw_encounter',
      objectId,
      beforeHash: null,
      afterHash: null,
      policyVersion,
      note,
    };
  }

  function errorCode(error) {
    const raw = typeof error?.code === 'string' && error.code.length > 0 ? error.code : null;
    if (raw === 'OPKEY_CONFLICT') return 'STALE';
    return raw !== null && PASSTHROUGH_ERROR_CODES.has(raw) ? raw : 'UNAVAILABLE';
  }

  function readOutcome(outcome) {
    if (isThenable(outcome)) {
      throw new MemoryRuleError('UNAVAILABLE', 'store.executeOperation must be synchronous');
    }
    if (!isPlainObject(outcome) || !isPlainObject(outcome.result)) {
      throw new MemoryRuleError(
        'UNAVAILABLE',
        'store.executeOperation must return {replayed, result}',
      );
    }
    return outcome;
  }

  // -----------------------------------------------------------------------
  // record_encounter
  // -----------------------------------------------------------------------

  /**
   * Persist one Encounter exactly as the core `createEncounter` builds it:
 * state=noticed, ttlAt=now+ttlMs (default 24h), validated sourceKind/sourceRef/observedCue,
   * optional occurredAt/contextSnippet/entityKeys/noveltySignal. Writes only
   * aw_encounter plus one aw_audit (encounter_noticed).
   *
   * @param {Record<string, unknown>} request
   */
  function recordEncounter(request) {
    try {
      if (!isPlainObject(request)) {
        return failure('INVALID', 'record_encounter expects an object argument');
      }
      if (!isNonEmptyString(request.opKey)) {
        return failure('INVALID', 'opKey must be a non-empty string');
      }
      const now = nowIso();
      const payload = payloadOf(request);
      const outcome = readOutcome(store.executeOperation(
        { opKey: request.opKey, method: RECORD_ENCOUNTER_METHOD, payload, at: now },
        (tx) => {
          const encounter = createEncounter({
            id: nextId('encounter'),
            now,
            ttlMs,
            sourceKind: request.sourceKind,
            sourceRef: request.sourceRef,
            observedCue: request.observedCue,
            occurredAt: request.occurredAt,
            contextSnippet: request.contextSnippet,
            entityKeys: request.entityKeys,
            noveltySignal: request.noveltySignal,
          });
          tx.insertEncounter(encounter);
          tx.insertAudit(auditRow({
            at: now,
            actor: 'provider',
            action: ENCOUNTER_SERVICE_AUDIT.NOTICED,
            objectId: encounter.id,
            note: `sourceKind=${encounter.sourceKind}`,
          }));
          return { ok: true, encounterId: encounter.id };
        },
      ));
      const receipt = outcome.result;
      if (receipt.ok !== true) {
        return { ...receipt, replayed: outcome.replayed === true };
      }
      const encounter = store.getEncounter(receipt.encounterId);
      if (!encounter) {
        throw new MemoryRuleError('UNAVAILABLE', 'encounter missing after record_encounter commit');
      }
      return {
        ok: true,
        encounterId: encounter.id,
        encounter,
        replayed: outcome.replayed === true,
      };
    } catch (error) {
      return failure(errorCode(error), error?.message ?? String(error));
    }
  }

  // -----------------------------------------------------------------------
  // sparkEncounter
  // -----------------------------------------------------------------------

  function hydrateSpark(outcome) {
    const receipt = outcome.result;
    const replayed = outcome.replayed === true;
    const encounter = typeof receipt.encounterId === 'string'
      ? (store.getEncounter(receipt.encounterId) ?? undefined)
      : undefined;
    if (receipt.ok === true) {
      const question = typeof receipt.questionId === 'string'
        ? (store.getQuestion(receipt.questionId) ?? null)
        : null;
      const interest = typeof receipt.interestId === 'string'
        ? (store.getInterest(receipt.interestId) ?? null)
        : null;
      return {
        ...receipt,
        ...(encounter === undefined ? {} : { encounter }),
        question: withEncounterAlias(question),
        interest,
        replayed,
      };
    }
    return {
      ...receipt,
      ...(receipt.detail === undefined ? { detail: SPARK_DETAIL[receipt.code] } : {}),
      ...(encounter === undefined ? {} : { encounter }),
      replayed,
    };
  }

  /**
   * Try to turn a noticed Encounter into an encounter-origin OpenQuestion.
   *
   * Gate order follows the pure core sparkEncounter:
   *   state !== noticed -> NOT_NOTICED (unchanged)
   *   ttl reached       -> EXPIRED   (state persisted as expired)
   *   curious !== true  -> NOT_CURIOUS (state persisted as ignored)
   *   herWords blank    -> NO_HER_WORDS (state persisted as ignored)
   * then the daily cap -> DAILY_LIMIT (state stays noticed)
   * then writeService.openQuestion({origin:'encounter', originEncounterId}).
   *
   * Only the successful path writes a question / Interest, and it does so
   * through the M1-04 write service (its validation, dedupe and audit still
   * apply). No MemoryRecord, Evidence, Touch or index update is created here.
   */
  function sparkEncounter(request) {
    try {
      if (!isPlainObject(request)) {
        return failure('INVALID', 'sparkEncounter expects an object argument');
      }
      if (!isNonEmptyString(request.opKey)) {
        return failure('INVALID', 'opKey must be a non-empty string');
      }
      if (!isNonEmptyString(request.encounterId)) {
        return failure('INVALID', 'encounterId must be a non-empty string');
      }
      const now = nowIso();
      const payload = payloadOf(request);
      const outcome = readOutcome(store.executeOperation(
        { opKey: request.opKey, method: ENCOUNTER_SPARK_METHOD, payload, at: now },
        (tx) => sparkInTransaction(tx, request, now),
      ));
      return hydrateSpark(outcome);
    } catch (error) {
      return failure(errorCode(error), error?.message ?? String(error));
    }
  }

  function sparkInTransaction(tx, request, now) {
    const encounter = tx.getEncounter(request.encounterId);
    if (!encounter) {
      throw new MemoryRuleError(
        'INVALID',
        `encounterId ${JSON.stringify(request.encounterId)} does not exist`,
      );
    }

    // The pure core rule owns the gate/state semantics; the placeholder
    // questionId only lets it reach its success branch (the real question is
    // created by writeService.openQuestion with its own generated id).
    const decision = sparkEncounterRule(encounter, {
      curious: request.curious,
      herWords: request.herWords,
      now,
      questionId: '__encounter_spark_pending__',
    });
    if (!decision.ok) {
      const nextState = decision.encounter.state;
      if (nextState !== encounter.state) {
        tx.updateEncounter(encounter.id, { state: nextState, updatedAt: now });
        tx.insertAudit(auditRow({
          at: now,
          actor: 'provider',
          action: nextState === ENCOUNTER_STATE.EXPIRED
            ? ENCOUNTER_SERVICE_AUDIT.EXPIRED
            : ENCOUNTER_SERVICE_AUDIT.IGNORED,
          objectId: encounter.id,
          note: `code=${decision.code}`,
        }));
      }
      return { ok: false, code: decision.code, encounterId: encounter.id };
    }

    const openRequest = {
      opKey: `${request.opKey}::open_question`,
      herWords: request.herWords,
      whyNow: request.whyNow,
      gap: request.gap,
      curious: true, // decision.ok means the core gate saw curious === true
      origin: 'encounter',
      originEncounterId: encounter.id,
      channelId: 'owner:desk',
      ...(request.whyInteresting === undefined ? {} : { whyInteresting: request.whyInteresting }),
      ...(request.text === undefined ? {} : { text: request.text }),
      ...(request.fromEventIds === undefined ? {} : { fromEventIds: request.fromEventIds }),
    };
    const opened = writeService.openQuestion(openRequest);
    if (!opened || opened.ok !== true) {
      const code = typeof opened?.code === 'string' ? opened.code : 'UNAVAILABLE';
      tx.insertAudit(auditRow({
        at: now,
        actor: 'provider',
        action: ENCOUNTER_SERVICE_AUDIT.REJECTED,
        objectId: encounter.id,
        note: `code=${code}`,
      }));
      return {
        ok: false,
        code,
        encounterId: encounter.id,
      };
    }

    return {
      ok: true,
      encounterId: encounter.id,
      questionId: opened.questionId,
      interestId: opened.interestId ?? opened.question?.interestId,
      deduped: opened.deduped === true,
    };
  }

  // -----------------------------------------------------------------------
  // ignoreEncounter (explicit noticed -> ignored)
  // -----------------------------------------------------------------------

  function hydrateEncounterResult(outcome) {
    const receipt = outcome.result;
    const replayed = outcome.replayed === true;
    const encounter = typeof receipt.encounterId === 'string'
      ? (store.getEncounter(receipt.encounterId) ?? undefined)
      : undefined;
    return {
      ...receipt,
      ...(encounter === undefined ? {} : { encounter }),
      replayed,
    };
  }

  function ignoreEncounter(request) {
    try {
      if (!isPlainObject(request)) {
        return failure('INVALID', 'ignoreEncounter expects an object argument');
      }
      if (!isNonEmptyString(request.opKey)) {
        return failure('INVALID', 'opKey must be a non-empty string');
      }
      if (!isNonEmptyString(request.encounterId)) {
        return failure('INVALID', 'encounterId must be a non-empty string');
      }
      const now = nowIso();
      const payload = payloadOf(request);
      const outcome = readOutcome(store.executeOperation(
        { opKey: request.opKey, method: ENCOUNTER_IGNORE_METHOD, payload, at: now },
        (tx) => {
          const encounter = tx.getEncounter(request.encounterId);
          if (!encounter) {
            throw new MemoryRuleError(
              'INVALID',
              `encounterId ${JSON.stringify(request.encounterId)} does not exist`,
            );
          }
          if (encounter.state !== ENCOUNTER_STATE.NOTICED) {
            return {
              ok: false,
              code: ENCOUNTER_SERVICE_CODES.NOT_NOTICED,
              encounterId: encounter.id,
            };
          }
          // Expiry wins: an already-due encounter becomes expired, not ignored.
          if (toEpochMs(now, 'now') >= toEpochMs(encounter.ttlAt, 'encounter.ttlAt')) {
            tx.updateEncounter(encounter.id, { state: ENCOUNTER_STATE.EXPIRED, updatedAt: now });
            tx.insertAudit(auditRow({
              at: now,
              actor: 'provider',
              action: ENCOUNTER_SERVICE_AUDIT.EXPIRED,
              objectId: encounter.id,
              note: 'code=TTL',
            }));
            return {
              ok: false,
              code: ENCOUNTER_SERVICE_CODES.EXPIRED,
              encounterId: encounter.id,
            };
          }
          tx.updateEncounter(encounter.id, { state: ENCOUNTER_STATE.IGNORED, updatedAt: now });
          tx.insertAudit(auditRow({
            at: now,
            actor: 'provider',
            action: ENCOUNTER_SERVICE_AUDIT.IGNORED,
            objectId: encounter.id,
            note: 'code=IGNORED',
          }));
          return { ok: true, encounterId: encounter.id };
        },
      ));
      return hydrateEncounterResult(outcome);
    } catch (error) {
      return failure(errorCode(error), error?.message ?? String(error));
    }
  }

  // -----------------------------------------------------------------------
  // TTL sweeper
  // -----------------------------------------------------------------------

  function sweepInTransaction(tx, now) {
    const candidates = tx.findEncounters({ state: ENCOUNTER_STATE.NOTICED });
    const expired = [];
    const skipped = [];
    const errors = [];
    let wrote = false;
    for (const encounter of candidates) {
      let due;
      try {
        due = toEpochMs(now, 'now') >= toEpochMs(encounter.ttlAt, 'encounter.ttlAt');
      } catch (error) {
        skipped.push(encounter.id);
        errors.push({
          encounterId: encounter.id,
          code: error?.code ?? 'INVALID',
          field: 'ttlAt',
        });
        continue;
      }
      if (!due) continue;
      tx.updateEncounter(encounter.id, { state: ENCOUNTER_STATE.EXPIRED, updatedAt: now });
      tx.insertAudit(auditRow({
        at: now,
        actor: 'provider',
        action: ENCOUNTER_SERVICE_AUDIT.EXPIRED,
        objectId: encounter.id,
        note: 'code=TTL',
      }));
      expired.push(encounter.id);
      wrote = true;
    }
    return {
      result: { ok: true, expired, skipped, errors, scanned: candidates.length },
      wrote,
    };
  }

  /**
   * Sweep noticed encounters whose ttlAt <= now to expired.
   * Accepts a bare Time or { now?, opKey? }; `now` defaults to the service
   * clock. Caller supplies now on the provider maintenance round (no timer is
   * created here). Malformed ttlAt values are isolated per row (skipped +
   * errors) and never roll back the healthy expiries of the same sweep.
   */
  function sweepExpired(input) {
    try {
      const request = input === undefined
        ? {}
        : isPlainObject(input)
          ? input
          : { now: input };
      if (
        hasOwn(request, 'opKey')
        && request.opKey !== undefined
        && !isNonEmptyString(request.opKey)
      ) {
        throw new MemoryRuleError('INVALID', 'opKey must be a non-empty string when provided');
      }
      const now = resolveNow(request.now);
      const payload = { now, policyVersion };
      const opKey = isNonEmptyString(request.opKey)
        ? request.opKey
        : `${ENCOUNTER_TTL_SWEEP_METHOD}:auto:${sha256(payload)}`;

      let outcome;
      try {
        outcome = readOutcome(store.executeOperation(
          {
            opKey,
            method: ENCOUNTER_TTL_SWEEP_METHOD,
            payload,
            at: now,
            summarizeResult: summarizeSweepReceipt,
          },
          (tx) => {
            const scan = sweepInTransaction(tx, now);
            // No state/audit write: let the transaction (including its
            // aw_idempotency placeholder) roll back. A fresh `now` with
            // nothing to do must not add one receipt row per sweep.
            if (!scan.wrote) throw new NoChangeRollback(scan.result);
            return scan.result;
          },
        ));
      } catch (error) {
        if (error instanceof NoChangeRollback) {
          return { ...error.result, replayed: false };
        }
        throw error;
      }
      return { ...outcome.result, replayed: outcome.replayed === true };
    } catch (error) {
      return sweepFailure(errorCode(error), error?.message ?? String(error));
    }
  }

  const service = {
    recordEncounter,
    sparkEncounter,
    ignoreEncounter,
    sweepExpired,
    ttlMs,
    policyVersion,
  };
  // Design names are snake_case; expose both spellings without duplicating code.
  service.record_encounter = recordEncounter;
  service.spark_encounter = sparkEncounter;
  service.spark = sparkEncounter;
  service.ignore_encounter = ignoreEncounter;
  service.ignore = ignoreEncounter;
  service.sweep = sweepExpired;
  service.expireDue = sweepExpired;
  return service;
}
