/**
 * M15-01 — curiosity_decay scheduler (owner:desk local layer).
 *
 * This service is deliberately narrow: it only moves existing MemoryRecord
 * rows that are already persisted. It does not create, delete, touch or
 * recall records, and it never starts a timer. The caller supplies `now`
 * (or configured clock) on each maintenance round; the provider's lazy /
 * low-peak maintenance entry calls into it.
 *
 * Rules (design v1.1 §2 I2, §3.2, §4.2 / architecture §2 / M15-01):
 *   - Scan only `entry='curiosity'`, `state in {active, provisional}` and the
 *     requested scope (`owner:desk` by default).
 *   - Expiry wins: `expiresAt` or `validTo` at or before `now` sets
 *     `state='expired'`. Anchor rows are never scanned or changed; their
 *     `reviewAt` review queue is outside this scheduler.
 *   - Otherwise apply the core pure rule `applyDecay` using the ABSOLUTE age
 *     `now - lastTouchedAt`: >= 14 days -> cooling, >= 28 days -> dormant.
 *     One scan may cross bands (fresh -> dormant at 40 days). State only moves
 *     down; a younger scan never promotes cooling/dormant back to fresh.
 *   - importance >= 0.8 stops at cooling by default. `coolingFloorEnabled`
 *     and `coolingFloorThreshold` are configurable (null threshold or
 *     `coolingFloorEnabled:false` disables the floor).
 *   - On decay only `curiosityState`, `downgradedAt`, `updatedAt` change.
 *     On expiry only `state`, `updatedAt` change. `confidence`, evidence,
 *     `lastTouchedAt`, touch counters, strengths and all wording stay intact.
 *     There is no delete and no retrievalStrength curve yet (curve is TBD
 *     in the design, so this layer does not invent one).
 *   - A state change gets one `aw_audit` row (hashes + ids only). A no-op
 *     scan writes no audit and no state.
 *   - Malformed `expiresAt`/`validTo`/`lastTouchedAt` values are isolated
 *     per record: that record is skipped (and gets a `record_decay_skipped`
 *     audit, deduped for an unchanged bad record), healthy records in the
 *     same scan still decay, and the result carries `skipped` ids plus
 *     `errors:[{recordId, code, field}]`. One bad row never rolls back the
 *     whole maintenance round.
 *
 * Idempotency:
 *   Every run is enclosed by `repository.executeOperation` (same
 *   BEGIN IMMEDIATE transaction as its audit/state writes). The method is
 *   `curiosity_decay`; payload contains now/scope/policyVersion and the
 *   effective thresholds. Callers may pass an explicit `opKey` (the
 *   internal API's design spelling). Without one, run/tick derives a stable
 *   opKey from the canonical payload, so repeating the exact same window
 *   replays the stored safe receipt (ids/numbers only) without re-running
 *   the transition or writing another audit. A different `now` is a new
 *   scan; already-decayed rows simply produce no change and no audit.
 *   Same opKey + different payload -> `{ok:false, code:'STALE'}`.
 *   A scan that performs no write at all (no state transition and no new
 *   skip audit) rolls its placeholder back, so repeated no-op maintenance
 *   with fresh `now` values does not grow aw_idempotency.
 *
 * API:
 *   createCuriosityDecay({ repository, now?, newId?, policyVersion?,
 *     coolingAfterMs?, dormantAfterMs?, coolingFloorEnabled?,
 *     coolingFloorThreshold?, scope? })
 *     -> { run(request?), tick(now?), policy }
 *   run({ now?, opKey?, scope?, policyVersion?, ...threshold overrides })
 *   tick(now) — convenience for run({now}); also accepts a request object.
 *
 * `run`/`tick` return a flat result:
 *   { ok:true, cooled:Id[], dormant:Id[], expired:Id[], skipped:Id[],
 *     errors:Array<{recordId,code,field?}>, scanned:number, replayed:boolean }
 *   | { ok:false, code, detail, cooled:[], dormant:[], expired:[],
 *       skipped:[], errors:[], scanned:0, replayed:false }
 * `cooled` = ids whose curiosityState became cooling in this scan;
 * `dormant` = ids whose curiosityState became dormant; `expired` = ids whose
 * record state became expired. `scanned` is the number of eligible
 * entry=curiosity active/provisional rows considered.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  CURIOSITY_COOLING_AFTER_MS,
  CURIOSITY_DORMANT_AFTER_MS,
  DEFAULT_COOLING_FLOOR,
  ENTRY,
  POLICY_VERSION,
  TOUCHABLE_RECORD_STATES,
} from '../core/constants.mjs';
import { MemoryRuleError } from '../core/errors.mjs';
import { stableStringify } from '../core/idempotency.mjs';
import { applyDecay } from '../core/lifecycle.mjs';
import { toEpochMs, toIsoTime } from '../core/time.mjs';

export const CURIOSITY_DECAY_METHOD = 'curiosity_decay';

/** Audit actions written by this scheduler (ids/hashes only, no raw words). */
export const CURIOSITY_DECAY_AUDIT = Object.freeze({
  COOLED: 'record_cooled',
  DORMANT: 'record_dormant',
  EXPIRED: 'record_expired',
  SKIPPED: 'record_decay_skipped',
});

const EXPIRY_FIELDS = Object.freeze(['expiresAt', 'validTo']);
const DEFAULT_SCOPE = 'owner:desk';
const PASSTHROUGH_ERROR_CODES = new Set(['INVALID', 'STALE', 'UNAVAILABLE', 'NOT_OWNER']);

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

function isPromiseLike(value) {
  return (
    value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function'
  );
}

function sha256(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function failure(code, detail) {
  return {
    ok: false,
    code,
    ...(detail === undefined ? {} : { detail }),
    cooled: [],
    dormant: [],
    expired: [],
    skipped: [],
    errors: [],
    scanned: 0,
    replayed: false,
  };
}

class NoChangeRollback extends Error {
  constructor(result) {
    super('curiosity_decay: scan performed no write');
    this.name = 'NoChangeRollback';
    this.code = 'CURIOSITY_DECAY_NO_CHANGE';
    this.result = result;
  }
}

function assertDuration(value, name) {
  if (!Number.isFinite(value) || value < 0) {
    throw new MemoryRuleError('INVALID', `${name} must be a non-negative finite number of milliseconds`);
  }
}

function validatePolicy(policy) {
  assertDuration(policy.coolingAfterMs, 'coolingAfterMs');
  assertDuration(policy.dormantAfterMs, 'dormantAfterMs');
  if (policy.dormantAfterMs < policy.coolingAfterMs) {
    throw new MemoryRuleError('INVALID', 'dormantAfterMs must not be less than coolingAfterMs');
  }
  if (
    policy.coolingFloorThreshold !== null
    && (typeof policy.coolingFloorThreshold !== 'number'
      || !Number.isFinite(policy.coolingFloorThreshold))
  ) {
    throw new MemoryRuleError('INVALID', 'coolingFloorThreshold must be a finite number or null');
  }
  if (!isNonEmptyString(policy.policyVersion)) {
    throw new MemoryRuleError('INVALID', 'policyVersion must be a non-empty string');
  }
  if (
    policy.scope !== null
    && policy.scope !== '*'
    && !isNonEmptyString(policy.scope)
  ) {
    throw new MemoryRuleError('INVALID', 'scope must be a non-empty string, null or "*"');
  }
}

/** Return the first due deadline field, or null when the record is not due. */
function dueExpiryField(record, nowMs) {
  for (const field of EXPIRY_FIELDS) {
    const raw = record[field];
    if (raw === null || raw === undefined || raw === '') continue;
    const deadlineMs = toEpochMs(raw, field);
    if (nowMs >= deadlineMs) return field;
  }
  return null;
}

/**
 * Validate every time value this scan will read for one candidate. On
 * failure return the offending field instead of throwing: bad records are
 * isolated by the caller and must not roll back healthy records.
 */
function candidateTimeError(record) {
  const fields = ['lastTouchedAt'];
  if (record.expiresAt !== null && record.expiresAt !== undefined && record.expiresAt !== '') {
    fields.push('expiresAt');
  }
  if (record.validTo !== null && record.validTo !== undefined && record.validTo !== '') {
    fields.push('validTo');
  }
  for (const field of fields) {
    try {
      toEpochMs(record[field], field);
    } catch (error) {
      if (error instanceof MemoryRuleError && error.code === 'INVALID') {
        return { field, code: 'INVALID' };
      }
      throw error;
    }
  }
  return null;
}

function summarizeReceipt(result) {
  return {
    ok: true,
    cooled: Array.isArray(result?.cooled) ? [...result.cooled] : [],
    dormant: Array.isArray(result?.dormant) ? [...result.dormant] : [],
    expired: Array.isArray(result?.expired) ? [...result.expired] : [],
    skipped: Array.isArray(result?.skipped) ? [...result.skipped] : [],
    errors: Array.isArray(result?.errors)
      ? result.errors.map((entry) => ({
        recordId: entry?.recordId,
        code: entry?.code,
        ...(entry?.field === undefined ? {} : { field: entry.field }),
      }))
      : [],
    scanned: Number.isFinite(result?.scanned) ? result.scanned : 0,
  };
}

/**
 * @param {{
 *   repository?: object,
 *   store?: object,
 *   now?: unknown | (() => unknown),
 *   newId?: (prefix: string) => string,
 *   policyVersion?: string,
 *   coolingAfterMs?: number,
 *   dormantAfterMs?: number,
 *   coolingFloorEnabled?: boolean,
 *   coolingFloorThreshold?: number | null,
 *   scope?: string | null,
 * }} [options]
 */
export function createCuriosityDecay(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError('createCuriosityDecay requires an options object');
  }
  const repository = hasOwn(options, 'repository') ? options.repository : options.store;
  if (
    !repository
    || typeof repository !== 'object'
    || typeof repository.findRecords !== 'function'
    || typeof repository.updateRecord !== 'function'
    || typeof repository.insertAudit !== 'function'
    || typeof repository.executeOperation !== 'function'
  ) {
    throw new TypeError(
      'createCuriosityDecay: repository must expose findRecords, updateRecord, insertAudit and executeOperation',
    );
  }
  if (options.newId !== undefined && typeof options.newId !== 'function') {
    throw new TypeError('createCuriosityDecay: newId must be a function');
  }

  const idFactory = options.newId ?? ((prefix) => `${prefix}_${randomUUID()}`);
  const nowOption = options.now;
  const defaultPolicy = {
    policyVersion: options.policyVersion === undefined ? POLICY_VERSION : options.policyVersion,
    coolingAfterMs:
      options.coolingAfterMs === undefined ? CURIOSITY_COOLING_AFTER_MS : options.coolingAfterMs,
    dormantAfterMs:
      options.dormantAfterMs === undefined ? CURIOSITY_DORMANT_AFTER_MS : options.dormantAfterMs,
    coolingFloorEnabled:
      options.coolingFloorEnabled === undefined ? true : options.coolingFloorEnabled === true,
    coolingFloorThreshold:
      options.coolingFloorThreshold === undefined
        ? DEFAULT_COOLING_FLOOR
        : options.coolingFloorThreshold,
    scope: options.scope === undefined ? DEFAULT_SCOPE : options.scope,
  };
  validatePolicy(defaultPolicy);

  function nextId(prefix) {
    const id = idFactory(prefix);
    if (!isNonEmptyString(id)) {
      throw new MemoryRuleError('INVALID', `newId(${JSON.stringify(prefix)}) returned an empty id`);
    }
    return id;
  }

  function resolveNow(requestNow) {
    let value = requestNow;
    if (value === undefined) {
      value = typeof nowOption === 'function' ? nowOption() : nowOption;
    }
    if (value === undefined) value = new Date();
    return toIsoTime(value, 'now');
  }

  function policyForRequest(request) {
    const pick = (name, fallback) => (
      hasOwn(request, name) && request[name] !== undefined ? request[name] : fallback
    );
    const policy = {
      policyVersion: pick('policyVersion', defaultPolicy.policyVersion),
      coolingAfterMs: pick('coolingAfterMs', defaultPolicy.coolingAfterMs),
      dormantAfterMs: pick('dormantAfterMs', defaultPolicy.dormantAfterMs),
      // Only an explicit true keeps the floor enabled (same rule as core).
      coolingFloorEnabled: pick('coolingFloorEnabled', defaultPolicy.coolingFloorEnabled) === true,
      coolingFloorThreshold: pick('coolingFloorThreshold', defaultPolicy.coolingFloorThreshold),
      scope: pick('scope', defaultPolicy.scope),
    };
    validatePolicy(policy);
    return policy;
  }

  function addAudit(tx, { now, policy, action, objectId, before, after, note }) {
    tx.insertAudit({
      id: nextId('audit'),
      at: now,
      actor: 'provider',
      action,
      objectType: 'aw_record',
      objectId,
      beforeHash: sha256(before),
      afterHash: sha256(after),
      policyVersion: policy.policyVersion,
      note,
    });
  }

  /**
   * One skip audit per unchanged bad record/field. A scan with only the same
   * already-audited bad row counts as a no-write scan and keeps no new
   * aw_idempotency row.
   */
  function recordSkip(tx, { now, policy, record, field, code }) {
    const beforeHash = sha256(record);
    const note = `field=${field};code=${code}`;
    if (typeof tx.findAudits === 'function') {
      const prior = tx.findAudits({
        objectType: 'aw_record',
        objectId: record.id,
        action: CURIOSITY_DECAY_AUDIT.SKIPPED,
      });
      if (prior.some((row) => row.beforeHash === beforeHash && row.note === note)) {
        return false;
      }
    }
    tx.insertAudit({
      id: nextId('audit'),
      at: now,
      actor: 'provider',
      action: CURIOSITY_DECAY_AUDIT.SKIPPED,
      objectType: 'aw_record',
      objectId: record.id,
      beforeHash,
      afterHash: null,
      policyVersion: policy.policyVersion,
      note,
    });
    return true;
  }

  function decayInTransaction(tx, { now, nowMs, policy }) {
    const filter = {
      entry: ENTRY.CURIOSITY,
      state: [...TOUCHABLE_RECORD_STATES],
    };
    if (policy.scope !== null && policy.scope !== '*') filter.scope = policy.scope;

    const candidates = tx.findRecords(filter);
    const cooled = [];
    const dormant = [];
    const expired = [];
    const skipped = [];
    const errors = [];
    let wrote = false;

    for (const before of candidates) {
      // Per-record validation: a malformed time on one candidate must not
      // abort the whole maintenance round. Skip it, audit the skip once, and
      // keep processing the remaining healthy rows.
      const timeError = candidateTimeError(before);
      if (timeError !== null) {
        skipped.push(before.id);
        errors.push({ recordId: before.id, code: timeError.code, field: timeError.field });
        if (recordSkip(tx, {
          now,
          policy,
          record: before,
          field: timeError.field,
          code: timeError.code,
        })) {
          wrote = true;
        }
        continue;
      }

      // Expiry takes precedence over curiosity aging: an expired record must
      // not be decayed (design §3.2). Only the state and updatedAt change.
      const deadlineField = dueExpiryField(before, nowMs);
      if (deadlineField !== null) {
        const after = tx.updateRecord(before.id, { state: 'expired', updatedAt: now });
        addAudit(tx, {
          now,
          policy,
          action: CURIOSITY_DECAY_AUDIT.EXPIRED,
          objectId: before.id,
          before,
          after,
          note: `deadline=${deadlineField};from=${before.state};to=expired`,
        });
        expired.push(before.id);
        wrote = true;
        continue;
      }

      let next;
      try {
        next = applyDecay(before, {
          now,
          coolingAfterMs: policy.coolingAfterMs,
          dormantAfterMs: policy.dormantAfterMs,
          coolingFloorEnabled: policy.coolingFloorEnabled,
          coolingFloorThreshold: policy.coolingFloorThreshold,
        });
      } catch (error) {
        if (error instanceof MemoryRuleError && error.code === 'INVALID') {
          skipped.push(before.id);
          errors.push({ recordId: before.id, code: 'INVALID', field: 'curiosityState' });
          if (recordSkip(tx, {
            now,
            policy,
            record: before,
            field: 'curiosityState',
            code: 'INVALID',
          })) {
            wrote = true;
          }
          continue;
        }
        throw error;
      }
      if (next.curiosityState === before.curiosityState) continue;

      const after = tx.updateRecord(before.id, {
        curiosityState: next.curiosityState,
        downgradedAt: next.downgradedAt,
        updatedAt: next.updatedAt,
      });
      const toDormant = next.curiosityState === 'dormant';
      addAudit(tx, {
        now,
        policy,
        action: toDormant ? CURIOSITY_DECAY_AUDIT.DORMANT : CURIOSITY_DECAY_AUDIT.COOLED,
        objectId: before.id,
        before,
        after,
        note: `from=${before.curiosityState};to=${next.curiosityState}`,
      });
      if (toDormant) dormant.push(before.id);
      else cooled.push(before.id);
      wrote = true;
    }

    return {
      result: { ok: true, cooled, dormant, expired, skipped, errors, scanned: candidates.length },
      wrote,
    };
  }

  function run(input) {
    try {
      // `run(now)` and `run({now})` are both accepted; tick(now) is the
      // explicit shorthand. A plain object is always a request object.
      const request = input === undefined
        ? {}
        : isPlainObject(input)
          ? input
          : { now: input };

      if (hasOwn(request, 'opKey') && request.opKey !== undefined && !isNonEmptyString(request.opKey)) {
        throw new MemoryRuleError('INVALID', 'opKey must be a non-empty string when provided');
      }

      const now = resolveNow(request.now);
      const nowMs = toEpochMs(now, 'now');
      const policy = policyForRequest(request);
      const payload = {
        scope: policy.scope,
        now,
        policyVersion: policy.policyVersion,
        coolingAfterMs: policy.coolingAfterMs,
        dormantAfterMs: policy.dormantAfterMs,
        coolingFloorEnabled: policy.coolingFloorEnabled,
        coolingFloorThreshold: policy.coolingFloorThreshold,
      };
      const opKey = isNonEmptyString(request.opKey)
        ? request.opKey
        : `${CURIOSITY_DECAY_METHOD}:auto:${sha256(payload)}`;

      let outcome;
      try {
        outcome = repository.executeOperation(
          {
            opKey,
            method: CURIOSITY_DECAY_METHOD,
            payload,
            at: now,
            summarizeResult: summarizeReceipt,
          },
          (tx) => {
            const scan = decayInTransaction(tx, { now, nowMs, policy });
            // No state/audit write: let the transaction (including its
            // aw_idempotency placeholder) roll back. A fresh `now` with
            // nothing to do must not add one receipt row per scan.
            if (!scan.wrote) throw new NoChangeRollback(scan.result);
            return scan.result;
          },
        );
      } catch (error) {
        if (error instanceof NoChangeRollback) {
          return { ...error.result, replayed: false };
        }
        throw error;
      }
      if (isPromiseLike(outcome)) {
        throw new MemoryRuleError('UNAVAILABLE', 'repository.executeOperation must be synchronous');
      }
      if (!isPlainObject(outcome) || !isPlainObject(outcome.result)) {
        throw new MemoryRuleError(
          'UNAVAILABLE',
          'repository.executeOperation must return {replayed, result}',
        );
      }
      return { ...outcome.result, replayed: outcome.replayed === true };
    } catch (error) {
      const rawCode = typeof error?.code === 'string' && error.code.length > 0 ? error.code : null;
      const code = rawCode !== null && PASSTHROUGH_ERROR_CODES.has(rawCode) ? rawCode : 'UNAVAILABLE';
      return failure(code, error?.message ?? String(error));
    }
  }

  function tick(now) {
    if (isPlainObject(now)) return run(now);
    return run(now === undefined ? {} : { now });
  }

  return Object.freeze({
    run,
    tick,
    method: CURIOSITY_DECAY_METHOD,
    policy: Object.freeze({ ...defaultPolicy }),
  });
}
