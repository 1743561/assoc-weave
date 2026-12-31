/**
 * M15-10 — Contradiction / expiry / supersede (owner:desk local layer).
 *
 * Design v1.0 §3.2 / architecture §2 (M15-10):
 *   - A conflict opens `aw_contradiction(state='open')`; every involved
 *     MemoryRecord becomes `disputed` in the same transaction. Both sides,
 *     their evidence links and supersede chains stay untouched.
 *   - Resolutions: superseded / provisional / retracted / needs_more, plus
 *     the terminal state `dismissed` (stored as state='dismissed',
 *     resolution=null because the schema has no 'dismissed' resolution).
 *     `needs_more` keeps the contradiction open and records disputed.
 *     `superseded`: losers -> superseded + supersededBy=winner; the winner's
 *     pre-dispute state is only a ceiling — it is re-checked against the
 *     CURRENT evidence via evidence-lifecycle's evaluateRecordEligibility and
 *     clamped to provisional when activeEligible is false; confidence is
 *     recomputed and `supersedes` points at the first loser. `retracted`
 *     and `dismissed` restores use the same current-evidence clamp.
 *     `provisional`: every record -> provisional (confidence re-synced).
 *   - `expiresAt` / `validTo` <= now on an active / provisional record sets
 *     state='expired' (evidence, confidence and curiosity fields intact).
 *     A review (or genuinely new evidence) can restore expired -> provisional
 *     (or active only when the CURRENT evidence re-earns activeEligible via
 *     computeConfidence) and renew the due deadline; the old deadline is
 *     cleared first so a restored record does not immediately expire again.
 *   - `supersede` wires the existing `supersedes` / `supersededBy` columns
 *     and marks the old record superseded. Nothing is physically deleted.
 *     A disputed record / any record in an open contradiction is refused
 *     (resolve is the only exit); old state allowed active/provisional/
 *     expired, successor active/provisional.
 *   - Every state transition writes one `aw_audit` row (actor + before/after
 *     hashes + ids/enums only in `note`). No belief table is written.
 *   - Every mutating method is wrapped in the Repository opKey envelope:
 *     same opKey + same payload replays the stored receipt and re-hydrates
 *     the canonical rows; same opKey + another payload -> STALE. Invalid
 *     input is thrown inside the transaction so the opKey stays retryable
 *     (no stuck receipt). Repeating a completed resolution / supersede is
 *     an `unchanged:true` no-op (no new audit).
 *
 * Conflict detection:
 *   Design gives no automatic semantic conflict predicate. `appraiseAndCommit`
 *   therefore accepts an explicit `conflictsWith: Id[]` (see write-service).
 *   Every id must be an existing active/provisional MemoryRecord; anything
 *   else is INVALID and the whole appraisal rolls back. No silent overwrite
 *   is possible: the old record keeps its gist/herWords/evidence; both sides
 *   join the contradiction's recordIds (new record first) and its
 *   evidenceIds is the union of both sides' `aw_record_evidence` links.
 *
 * Public API (`createContradictionService({repository|store, now?, newId?,
 * policyVersion?})`):
 *   open({opKey, recordIds, questionId?}) -> {ok, contradictionId, ...}
 *     Standalone conflict for two or more EXISTING active/provisional records
 *     (appraise uses the same in-transaction helper instead).
 *   resolve({opKey, contradictionId, resolution, winnerRecordId?,
 *     retractedRecordIds?, followUpQuestionId?, followUp?})
 *     - resolution: superseded | provisional | retracted | needs_more | dismissed
 *     - dismissed contradictions refuse followUp on every path
 *     - followUpQuestionId links an existing live question of the same
 *       interest and reopens an answered Interest;
 *     - followUp: {herWords, gap, whyNow, whyInteresting?, text?, origin?}
 *       creates the new OpenQuestion through the same input checks as
 *       open_question (herWords / gap.missing / whyNow required; no bypass,
 *       encounter origin refused) under the old question's Interest,
 *       answered -> open, Interest.reopenedFrom = old question.
 *   openFollowUp({opKey, contradictionId, herWords, gap, whyNow,
 *     whyInteresting?, text?, origin?}) -> the same follow-up creation without
 *     also resolving.
 *   expireDue({opKey?, now?, scope?, recordIds?, entry?}) -> {expiredIds,...}
 *     Sweeps active/provisional records whose expiresAt or validTo <= now.
 *     Without opKey every sweep gets a FRESH opKey (same-now sweeps must see
 *     rows that became due after a previous sweep); an explicit opKey still
 *     replays its stored receipt.
 *   restore({opKey, recordId, state?, expiresAt?, validTo?, reviewed?,
 *     reviewRef?, evidenceIds?}) -> expired -> provisional (default), or
 *     active only if computeConfidence on the CURRENT evidence says
 *     activeEligible (threshold; snapshot_verified rows required). Requires
 *     reviewed=true / non-empty reviewRef / genuinely NEW evidenceIds.
 *     evidenceIds must be unlinked, from the same fromQuestionId, state
 *     active and not stale; they are linked, never replace old links.
 *     Omitting expiresAt/validTo clears any deadline that is due now;
 *     providing one must be in the future.
 *   supersede({opKey, recordId, supersededBy}) -> old.state=superseded,
 *     old.supersededBy=new, new.supersedes=old (existing links are never
 *     overwritten; cycles rejected; disputed/open-contradiction records
 *     refused).
 *   getContradiction(id), listContradictions(filter?) — read-through helpers.
 *
 * In-transaction helpers exported for write-service.appraiseCuriosity (they
 * run on the SAME tx and never call executeOperation themselves):
 *   validateConflictTargets(tx, ids)
 *   openContradictionForAppraisal(tx, {questionId, newRecordId,
 *     conflictRecordIds, now, newId, policyVersion})
 */

import { createHash, randomUUID } from 'node:crypto';
import { POLICY_VERSION } from '../core/constants.mjs';
import { MemoryRuleError } from '../core/errors.mjs';
import { stableStringify } from '../core/idempotency.mjs';
import { toEpochMs, toIsoTime } from '../core/time.mjs';
import { evaluateRecordEligibility } from './evidence-lifecycle.mjs';

/** executeOperation method names. */
export const CONTRADICTION_METHOD = Object.freeze({
  OPEN: 'contradiction_open',
  RESOLVE: 'contradiction_resolve',
  FOLLOW_UP: 'contradiction_follow_up',
  EXPIRE: 'contradiction_expire',
  RESTORE: 'contradiction_restore',
  SUPERSEDE: 'contradiction_supersede',
});

/**
 * Values accepted by resolve(). `dismissed` is a contradiction STATE, not a
 * stored resolution (aw_contradiction.resolution stays NULL for it).
 */
export const CONTRADICTION_RESOLUTIONS = Object.freeze([
  'superseded',
  'provisional',
  'retracted',
  'needs_more',
  'dismissed',
]);

/** Audit actions written by this service (ids/enums only in notes). */
export const CONTRADICTION_AUDIT = Object.freeze({
  CONTRADICTION_OPENED: 'contradiction_opened',
  RECORD_DISPUTED: 'record_disputed',
  CONTRADICTION_RESOLVED: 'contradiction_resolved',
  CONTRADICTION_DISMISSED: 'contradiction_dismissed',
  CONTRADICTION_NEEDS_MORE: 'contradiction_needs_more',
  CONTRADICTION_FOLLOW_UP_LINKED: 'contradiction_follow_up_linked',
  RECORD_STATE_CHANGED: 'record_state_changed',
  RECORD_SUPERSEDED: 'record_superseded',
  RECORD_SUPERSEDES_LINKED: 'record_supersedes_linked',
  RECORD_RETRACTED: 'record_retracted',
  RECORD_EXPIRED: 'record_expired',
  RECORD_RESTORED: 'record_restored',
  QUESTION_REOPENED: 'question_reopened',
  INTEREST_STATE_CHANGED: 'interest_state_changed',
  INTEREST_REOPENED: 'interest_reopened',
});

const DISPUTABLE_RECORD_STATES = Object.freeze(['active', 'provisional']);
const RESTORABLE_RECORD_STATES = Object.freeze(['active', 'provisional']);
const EXPIRY_FIELDS = Object.freeze(['expiresAt', 'validTo']);
const QUESTION_ORIGINS = Object.freeze(['conversation', 'interest-gate']);
const PASSTHROUGH_ERROR_CODES = new Set(['INVALID', 'STALE', 'UNAVAILABLE', 'NO_HER_WORDS']);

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
  return detail === undefined ? { ok: false, code } : { ok: false, code, detail };
}

function payloadOf(request) {
  const { opKey: _opKey, ...payload } = request;
  return payload;
}

function normalizeGap(raw) {
  if (!isPlainObject(raw)) return null;
  if (!isNonEmptyString(raw.missing)) return null;
  const known = raw.known === undefined ? [] : raw.known;
  const guesses = raw.guesses === undefined ? [] : raw.guesses;
  if (!Array.isArray(known) || known.some((item) => typeof item !== 'string')) return null;
  if (!Array.isArray(guesses) || guesses.some((item) => typeof item !== 'string')) return null;
  return { known: [...known], missing: raw.missing, guesses: [...guesses] };
}

/** Find the first expiry field whose deadline is at or before nowMs. */
function dueExpiryField(record, nowMs) {
  for (const field of EXPIRY_FIELDS) {
    const raw = record[field];
    if (raw === null || raw === undefined || raw === '') continue;
    let deadlineMs;
    try {
      deadlineMs = toEpochMs(raw, field);
    } catch {
      continue; // an unreadable time never expires the record
    }
    if (nowMs >= deadlineMs) return field;
  }
  return null;
}

/**
 * Validate the explicit conflict list used by appraise. Returns
 * `{ok:true, ids, records}` with duplicates removed, or `{ok:false, code,
 * detail}`. Only active / provisional records may be disputed.
 */
export function validateConflictTargets(tx, conflictRecordIds) {
  if (!Array.isArray(conflictRecordIds) || conflictRecordIds.length === 0) {
    return {
      ok: false,
      code: 'INVALID',
      detail: 'conflictsWith must be a non-empty array of record ids',
    };
  }
  if (conflictRecordIds.some((id) => !isNonEmptyString(id))) {
    return { ok: false, code: 'INVALID', detail: 'conflictsWith must contain non-blank record ids' };
  }
  const ids = [...new Set(conflictRecordIds)];
  const records = [];
  for (const id of ids) {
    const record = tx.getRecord(id);
    if (!record) {
      return { ok: false, code: 'INVALID', detail: `conflictsWith record ${JSON.stringify(id)} does not exist` };
    }
    if (!DISPUTABLE_RECORD_STATES.includes(record.state)) {
      return {
        ok: false,
        code: 'INVALID',
        detail: `conflictsWith record ${JSON.stringify(id)} is ${String(record.state)}; only active/provisional records can be disputed`,
      };
    }
    records.push(record);
  }
  return { ok: true, ids, records };
}

/** Union of every record's aw_record_evidence ids, preserving first-seen order. */
function collectEvidenceIds(tx, recordIds) {
  const out = [];
  const seen = new Set();
  for (const recordId of recordIds) {
    let ids = [];
    if (typeof tx.listRecordEvidence === 'function') {
      ids = tx.listRecordEvidence(recordId) ?? [];
    } else if (typeof tx.getRecordWithEvidence === 'function') {
      ids = tx.getRecordWithEvidence(recordId)?.evidenceIds ?? [];
    }
    for (const evidenceId of Array.isArray(ids) ? ids : []) {
      if (typeof evidenceId === 'string' && !seen.has(evidenceId)) {
        seen.add(evidenceId);
        out.push(evidenceId);
      }
    }
  }
  return out;
}

/**
 * Open a contradiction for a freshly written appraisal record, INSIDE the
 * caller's existing Repository transaction (write-service). Marks every
 * involved record — the new record first, then the old conflict targets —
 * `disputed` and stores the union of both sides' evidence ids.
 *
 * @returns {{contradictionId:string, contradiction:object, recordIds:string[], evidenceIds:string[]}}
 */
export function openContradictionForAppraisal(tx, options) {
  const {
    questionId = null,
    newRecordId,
    conflictRecordIds,
    now,
    newId,
    policyVersion = POLICY_VERSION,
  } = options ?? {};
  if (!isNonEmptyString(newRecordId)) {
    throw new MemoryRuleError('INVALID', 'contradiction: newRecordId is required');
  }
  if (typeof newId !== 'function') {
    throw new MemoryRuleError('INVALID', 'contradiction: newId factory is required');
  }
  if (!Array.isArray(conflictRecordIds) || conflictRecordIds.length === 0) {
    throw new MemoryRuleError('INVALID', 'contradiction: conflictRecordIds must be a non-empty array');
  }
  if (conflictRecordIds.some((id) => !isNonEmptyString(id))) {
    throw new MemoryRuleError('INVALID', 'contradiction: conflict record ids must be non-blank strings');
  }
  const conflictIds = [...new Set(conflictRecordIds)];
  if (conflictIds.includes(newRecordId)) {
    throw new MemoryRuleError('INVALID', 'contradiction: a record cannot conflict with itself');
  }
  const newRecord = tx.getRecord(newRecordId);
  if (!newRecord) throw new MemoryRuleError('INVALID', 'contradiction: new record does not exist');
  if (!DISPUTABLE_RECORD_STATES.includes(newRecord.state)) {
    throw new MemoryRuleError(
      'INVALID',
      `contradiction: new record state ${String(newRecord.state)} cannot be disputed`,
    );
  }
  const checked = validateConflictTargets(tx, conflictIds);
  if (!checked.ok) throw new MemoryRuleError(checked.code, checked.detail);
  if (!isNonEmptyString(now)) throw new MemoryRuleError('INVALID', 'contradiction: now is required');

  const recordIds = [newRecordId, ...checked.ids];
  const evidenceIds = collectEvidenceIds(tx, recordIds);
  const contradictionId = newId('contradiction');
  if (!isNonEmptyString(contradictionId)) {
    throw new MemoryRuleError('INVALID', 'contradiction: newId returned an empty id');
  }
  const contradiction = {
    id: contradictionId,
    questionId: questionId ?? null,
    state: 'open',
    resolution: null,
    followUpQuestionId: null,
    detectedAt: now,
    recordIds,
    evidenceIds,
    createdAt: now,
    updatedAt: now,
  };
  tx.insertContradiction(contradiction);
  tx.insertAudit({
    id: newId('audit'),
    at: now,
    actor: 'provider',
    action: CONTRADICTION_AUDIT.CONTRADICTION_OPENED,
    objectType: 'aw_contradiction',
    objectId: contradictionId,
    beforeHash: null,
    afterHash: sha256(contradiction),
    policyVersion,
    note: `records=${recordIds.length};evidence=${evidenceIds.length}`,
  });

  for (const recordId of recordIds) {
    const before = txtRecord(tx, recordId);
    const after = tx.updateRecord(recordId, { state: 'disputed', updatedAt: now });
    tx.insertAudit({
      id: newId('audit'),
      at: now,
      actor: 'provider',
      action: CONTRADICTION_AUDIT.RECORD_DISPUTED,
      objectType: 'aw_record',
      objectId: recordId,
      beforeHash: sha256(before),
      afterHash: sha256(after),
      policyVersion,
      note: `from=${before.state};to=disputed;contradictionId=${contradictionId}`,
    });
  }

  return { contradictionId, contradiction, recordIds, evidenceIds };
}

function txtRecord(tx, recordId) {
  const record = tx.getRecord(recordId);
  if (!record) throw new MemoryRuleError('INVALID', `record ${JSON.stringify(recordId)} does not exist`);
  return record;
}

class NoChangeRollback extends Error {
  constructor(result) {
    super('contradiction_expire: scan performed no write');
    this.name = 'NoChangeRollback';
    this.code = 'CONTRADICTION_EXPIRE_NO_CHANGE';
    this.result = result;
  }
}

function summarizeExpire(result) {
  return {
    ok: true,
    expiredIds: Array.isArray(result?.expiredIds) ? [...result.expiredIds] : [],
    skippedIds: Array.isArray(result?.skippedIds) ? [...result.skippedIds] : [],
    scanned: Number.isFinite(result?.scanned) ? result.scanned : 0,
  };
}

/**
 * @param {{
 *   repository?: object, store?: object,
 *   now?: unknown | (() => unknown),
 *   newId?: (prefix: string) => string,
 *   policyVersion?: string,
 * }} [options]
 */
export function createContradictionService(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError('createContradictionService requires an options object');
  }
  const repository = hasOwn(options, 'repository') ? options.repository : options.store;
  const required = [
    'executeOperation',
    'getContradiction',
    'updateContradiction',
    'insertContradiction',
    'getRecord',
    'updateRecord',
    'getQuestion',
    'getInterest',
    'updateInterest',
    'insertQuestion',
    'insertAudit',
    'findAudits',
  ];
  if (
    !repository
    || typeof repository !== 'object'
    || required.some((name) => typeof repository[name] !== 'function')
  ) {
    throw new TypeError(
      `createContradictionService: repository must expose ${required.join(', ')}`,
    );
  }
  if (options.newId !== undefined && typeof options.newId !== 'function') {
    throw new TypeError('createContradictionService: newId must be a function');
  }

  const idFactory = options.newId ?? ((prefix) => `${prefix}_${randomUUID()}`);
  const policyVersion = options.policyVersion === undefined ? POLICY_VERSION : options.policyVersion;
  if (!isNonEmptyString(policyVersion)) {
    throw new TypeError('createContradictionService: policyVersion must be a non-empty string');
  }
  const nowOption = options.now;

  function nextId(prefix) {
    const id = idFactory(prefix);
    if (!isNonEmptyString(id)) {
      throw new MemoryRuleError('INVALID', `newId(${JSON.stringify(prefix)}) returned an empty id`);
    }
    return id;
  }

  function nowIso(explicit) {
    let value = explicit;
    if (value === undefined) value = typeof nowOption === 'function' ? nowOption() : nowOption;
    if (value === undefined) value = new Date();
    return toIsoTime(value, 'now');
  }

  function recordWithEvidence(recordId) {
    if (typeof repository.getRecordWithEvidence === 'function') {
      const record = repository.getRecordWithEvidence(recordId);
      if (record) return record;
    }
    const record = repository.getRecord(recordId);
    if (!record) return null;
    const evidenceIds = typeof repository.listRecordEvidence === 'function'
      ? repository.listRecordEvidence(recordId)
      : [];
    return { ...record, evidenceIds: [...evidenceIds] };
  }

  function hydrateContradiction(receipt) {
    if (!isPlainObject(receipt) || !isNonEmptyString(receipt.contradictionId)) return receipt;
    const contradiction = repository.getContradiction(receipt.contradictionId);
    if (!contradiction) {
      throw new MemoryRuleError('UNAVAILABLE', 'contradiction missing after commit');
    }
    const hydrated = {
      ...receipt,
      contradiction,
      state: contradiction.state,
      resolution: contradiction.resolution,
      followUpQuestionId: contradiction.followUpQuestionId ?? null,
    };
    hydrated.records = (Array.isArray(contradiction.recordIds) ? contradiction.recordIds : [])
      .map((recordId) => recordWithEvidence(recordId))
      .filter((record) => record !== null);
    if (isNonEmptyString(contradiction.followUpQuestionId)) {
      hydrated.followUpQuestion = repository.getQuestion(contradiction.followUpQuestionId) ?? null;
    }
    return hydrated;
  }

  function hydrateRecordResult(receipt) {
    if (!isPlainObject(receipt) || !isNonEmptyString(receipt.recordId)) return receipt;
    const hydrated = { ...receipt };
    const record = recordWithEvidence(receipt.recordId);
    if (record) hydrated.record = record;
    if (record && isNonEmptyString(record.supersededBy)) {
      const successor = recordWithEvidence(record.supersededBy);
      if (successor) hydrated.supersedingRecord = successor;
    }
    if (isNonEmptyString(receipt.contradictionId)) return hydrateContradiction(hydrated);
    return hydrated;
  }

  /** Run fn inside repository.executeOperation and normalise errors. */
  function runOperation(request, method, fn, hydrate) {
    if (!isPlainObject(request)) return failure('INVALID', 'request must be a plain object');
    if (!isNonEmptyString(request.opKey)) {
      return failure('INVALID', 'opKey must be a non-empty string');
    }
    try {
      const outcome = repository.executeOperation(
        { opKey: request.opKey, method, payload: payloadOf(request) },
        fn,
      );
      if (isPromiseLike(outcome)) {
        throw new MemoryRuleError('UNAVAILABLE', 'repository.executeOperation must be synchronous');
      }
      if (!isPlainObject(outcome) || !hasOwn(outcome, 'result') || !isPlainObject(outcome.result)) {
        throw new MemoryRuleError(
          'UNAVAILABLE',
          'repository.executeOperation must return {replayed, result}',
        );
      }
      const publicResult = typeof hydrate === 'function' ? hydrate(outcome.result) : outcome.result;
      if (!isPlainObject(publicResult)) {
        throw new MemoryRuleError('UNAVAILABLE', 'contradiction hydration returned a non-object');
      }
      return { ...publicResult, replayed: outcome.replayed === true };
    } catch (error) {
      const rawCode = typeof error?.code === 'string' && error.code.length > 0 ? error.code : null;
      const code = rawCode !== null && PASSTHROUGH_ERROR_CODES.has(rawCode) ? rawCode : 'UNAVAILABLE';
      return { ok: false, code, detail: error?.message ?? String(error), replayed: false };
    }
  }

  function audit(tx, at, actor, action, objectType, objectId, before, after, note) {
    tx.insertAudit({
      id: nextId('audit'),
      at,
      actor,
      action,
      objectType,
      objectId,
      beforeHash: before === null || before === undefined ? null : sha256(before),
      afterHash: after === null || after === undefined ? null : sha256(after),
      policyVersion,
      note: note ?? null,
    });
  }

  /**
   * The state a record had immediately before this contradiction disputed it.
   * The opening audit note is the authority (schema has no column for it).
   */
  function stateBeforeDispute(tx, recordId, contradictionId) {
    const audits = tx.findAudits({
      objectType: 'aw_record',
      objectId: recordId,
      action: CONTRADICTION_AUDIT.RECORD_DISPUTED,
    });
    for (let index = audits.length - 1; index >= 0; index -= 1) {
      const note = typeof audits[index].note === 'string' ? audits[index].note : '';
      if (!note.includes(`contradictionId=${contradictionId}`)) continue;
      const match = /(?:^|;)from=(active|provisional)(?:;|$)/.exec(note);
      if (match) return match[1];
    }
    return 'provisional';
  }

  function evidenceRowsForRecord(tx, recordId) {
    if (typeof tx.listEvidenceForRecord === 'function') {
      const rows = tx.listEvidenceForRecord(recordId);
      if (Array.isArray(rows)) return rows;
    }
    if (typeof tx.listRecordEvidence === 'function' && typeof tx.getEvidence === 'function') {
      const ids = tx.listRecordEvidence(recordId) ?? [];
      return ids
        .map((evidenceId) => tx.getEvidence(evidenceId))
        .filter((row) => row !== null && row !== undefined);
    }
    return [];
  }

  /**
   * Run the shared evidence-lifecycle eligibility helper on the CURRENT linked
   * evidence of a record. Returns null on any error (callers fail closed).
   */
  function evaluateCurrentEligibility(tx, record, now) {
    try {
      return evaluateRecordEligibility(record, evidenceRowsForRecord(tx, record.id), { now });
    } catch {
      return null;
    }
  }

  /**
   * Dismissed / superseded winner / retracted survivor: the pre-dispute state
   * is only a ceiling. Restoring `active` additionally requires the CURRENT
   * evidence to pass the shared activeEligible threshold; otherwise clamp to
   * provisional. A provisional pre-state is never promoted here.
   */
  function restoredResolutionState(tx, record, contradictionId, now) {
    const desired = stateBeforeDispute(tx, record.id, contradictionId);
    const evaluation = evaluateCurrentEligibility(tx, record, now);
    const activeEligible = evaluation !== null && evaluation.activeEligible === true;
    const state = desired === 'active' && !activeEligible ? 'provisional' : desired;
    return { desired, state, evaluation, activeEligible };
  }

  // -----------------------------------------------------------------------
  // standalone open (existing records; appraise has its own in-tx helper)
  // -----------------------------------------------------------------------
  function open(request) {
    return runOperation(request, CONTRADICTION_METHOD.OPEN, (tx) => {
      if (!Array.isArray(request.recordIds) || request.recordIds.length < 2) {
        throw new MemoryRuleError('INVALID', 'recordIds must list at least two MemoryRecord ids');
      }
      if (request.recordIds.some((id) => !isNonEmptyString(id))) {
        throw new MemoryRuleError('INVALID', 'recordIds must contain non-blank strings');
      }
      const recordIds = [...new Set(request.recordIds)];
      if (recordIds.length < 2) {
        throw new MemoryRuleError('INVALID', 'recordIds must list at least two distinct records');
      }
      let questionId = null;
      if (request.questionId !== undefined && request.questionId !== null) {
        if (!isNonEmptyString(request.questionId)) {
          throw new MemoryRuleError('INVALID', 'questionId must be a non-blank string or null');
        }
        if (!tx.getQuestion(request.questionId)) {
          throw new MemoryRuleError('INVALID', 'questionId does not exist');
        }
        questionId = request.questionId;
      }
      const checked = validateConflictTargets(tx, recordIds);
      if (!checked.ok) throw new MemoryRuleError(checked.code, checked.detail);
      const now = nowIso();
      const created = openContradictionForAppraisal(tx, {
        questionId,
        newRecordId: recordIds[0],
        conflictRecordIds: recordIds.slice(1),
        now,
        newId: nextId,
        policyVersion,
      });
      return { ok: true, contradictionId: created.contradictionId };
    }, hydrateContradiction);
  }

  // -----------------------------------------------------------------------
  // follow-up helper (opened when a contradiction is resolved / linked)
  // -----------------------------------------------------------------------
  function validateFollowUpFields(request) {
    if (!isNonEmptyString(request.herWords)) {
      throw new MemoryRuleError('NO_HER_WORDS', 'followUp.herWords must be a non-blank string');
    }
    if (!isNonEmptyString(request.whyNow)) {
      throw new MemoryRuleError('INVALID', 'followUp.whyNow must be a non-blank string');
    }
    const gap = normalizeGap(request.gap);
    if (gap === null) {
      throw new MemoryRuleError(
        'INVALID',
        'followUp.gap must be {known?: string[], missing: non-blank string, guesses?: string[]}',
      );
    }
    let origin = 'conversation';
    if (request.origin !== undefined && request.origin !== null) {
      origin = request.origin === 'curiosity' ? 'conversation' : request.origin;
      if (!QUESTION_ORIGINS.includes(origin)) {
        throw new MemoryRuleError(
          'INVALID',
          'followUp.origin must be conversation or interest-gate (encounter needs its own gate and cannot be used here)',
        );
      }
    }
    const whyInteresting = isNonEmptyString(request.whyInteresting)
      ? request.whyInteresting
      : request.whyNow;
    let text = request.herWords;
    if (request.text !== undefined && request.text !== null) {
      if (typeof request.text !== 'string' || request.text.trim().length === 0) {
        throw new MemoryRuleError('INVALID', 'followUp.text must be a non-blank string');
      }
      text = request.text;
    }
    return { herWords: request.herWords, whyNow: request.whyNow, gap, origin, whyInteresting, text };
  }

  function linkFollowUpQuestion(tx, contradiction, followUpQuestionId, now) {
    if (!isNonEmptyString(followUpQuestionId)) {
      throw new MemoryRuleError('INVALID', 'followUpQuestionId must be a non-blank string');
    }
    if (contradiction.followUpQuestionId === followUpQuestionId) return null;
    if (isNonEmptyString(contradiction.followUpQuestionId)) {
      throw new MemoryRuleError('INVALID', 'contradiction already has a different followUpQuestionId');
    }
    if (followUpQuestionId === contradiction.questionId) {
      throw new MemoryRuleError('INVALID', 'followUpQuestionId must be a NEW question, not the original one');
    }
    const question = tx.getQuestion(followUpQuestionId);
    if (!question) throw new MemoryRuleError('INVALID', 'followUpQuestionId does not exist');
    if (!['open', 'in_check', 'parked'].includes(question.state)) {
      throw new MemoryRuleError('INVALID', `follow-up question state ${String(question.state)} is not open`);
    }
    const oldQuestion = contradiction.questionId ? tx.getQuestion(contradiction.questionId) : null;
    if (!oldQuestion) {
      throw new MemoryRuleError('INVALID', 'contradiction has no questionId to reopen an Interest from');
    }
    if (question.interestId !== oldQuestion.interestId) {
      throw new MemoryRuleError(
        'INVALID',
        'follow-up question must belong to the same Interest as the contradicted question',
      );
    }
    const interest = tx.getInterest(oldQuestion.interestId);
    if (!interest) throw new MemoryRuleError('INVALID', 'interest does not exist');
    const beforeInterest = interest;
    let nextInterestState = interest.state;
    if (interest.state === 'abandoned') {
      throw new MemoryRuleError('INVALID', 'an abandoned Interest cannot be silently reopened');
    }
    if (question.state === 'in_check') nextInterestState = 'probing';
    else if (interest.state !== 'open') nextInterestState = 'open';
    if (nextInterestState !== interest.state || interest.reopenedFrom !== oldQuestion.id) {
      tx.updateInterest(interest.id, {
        state: nextInterestState,
        reopenedFrom: oldQuestion.id,
        updatedAt: now,
      });
      audit(
        tx,
        now,
        'her',
        CONTRADICTION_AUDIT.INTEREST_STATE_CHANGED,
        'aw_interest',
        interest.id,
        beforeInterest,
        tx.getInterest(interest.id),
        `from=${interest.state};to=${nextInterestState};reopenedFrom=${oldQuestion.id}`,
      );
    }
    return linkContradictionQuestion(tx, contradiction, followUpQuestionId, now);
  }

  function linkContradictionQuestion(tx, contradiction, followUpQuestionId, now) {
    const after = tx.updateContradiction(contradiction.id, {
      followUpQuestionId,
      updatedAt: now,
    });
    audit(
      tx,
      now,
      'her',
      CONTRADICTION_AUDIT.CONTRADICTION_FOLLOW_UP_LINKED,
      'aw_contradiction',
      contradiction.id,
      contradiction,
      after,
      `followUpQuestionId=${followUpQuestionId}`,
    );
    return after;
  }

  /** Create a new OpenQuestion under the old question's Interest (same input limits). */
  function createFollowUpInTransaction(tx, contradiction, fields, now) {
    if (isNonEmptyString(contradiction.followUpQuestionId)) {
      throw new MemoryRuleError('INVALID', 'contradiction already has a followUpQuestionId');
    }
    const oldQuestion = contradiction.questionId ? tx.getQuestion(contradiction.questionId) : null;
    if (!oldQuestion) {
      throw new MemoryRuleError('INVALID', 'contradiction has no questionId to reopen an Interest from');
    }
    const interest = tx.getInterest(oldQuestion.interestId);
    if (!interest) throw new MemoryRuleError('INVALID', 'interest does not exist');
    if (interest.state === 'abandoned') {
      throw new MemoryRuleError('INVALID', 'an abandoned Interest cannot be silently reopened');
    }
    if (typeof tx.findLiveQuestionByInterest === 'function') {
      const live = tx.findLiveQuestionByInterest({ interestId: interest.id });
      if (live) {
        throw new MemoryRuleError(
          'INVALID',
          `interest already has a live question (${live.id}); answer or park it before opening a follow-up`,
        );
      }
    }
    const questionId = nextId('question');
    const question = {
      id: questionId,
      interestId: interest.id,
      text: fields.text,
      herWords: fields.herWords,
      gap: fields.gap,
      expectedInfoGain: null,
      learnability: null,
      cost: null,
      whyNow: fields.whyNow,
      origin: fields.origin,
      originRef: null,
      state: 'open',
      askCount: 0,
      lastShownTurnId: null,
      nextReviewAt: null,
      createdAt: now,
      updatedAt: now,
    };
    tx.insertQuestion(question);
    audit(
      tx,
      now,
      'her',
      CONTRADICTION_AUDIT.QUESTION_REOPENED,
      'aw_question',
      questionId,
      null,
      question,
      `reopenedFrom=${oldQuestion.id};interestId=${interest.id};contradictionId=${contradiction.id}`,
    );
    const beforeInterest = interest;
    tx.updateInterest(interest.id, {
      state: 'open',
      reopenedFrom: oldQuestion.id,
      updatedAt: now,
    });
    audit(
      tx,
      now,
      'her',
      CONTRADICTION_AUDIT.INTEREST_STATE_CHANGED,
      'aw_interest',
      interest.id,
      beforeInterest,
      tx.getInterest(interest.id),
      `from=${interest.state};to=open;reopenedFrom=${oldQuestion.id}`,
    );
    linkContradictionQuestion(tx, contradiction, questionId, now);
    return questionId;
  }

  /** Apply optional follow-up fields of a resolve() request (in the same tx). */
  function applyResolutionFollowUp(tx, contradictionId, request, now) {
    const contradiction = tx.getContradiction(contradictionId);
    const hasId = request.followUpQuestionId !== undefined && request.followUpQuestionId !== null;
    const hasSpec = request.followUp !== undefined && request.followUp !== null;
    if (hasId && hasSpec) {
      throw new MemoryRuleError('INVALID', 'pass either followUpQuestionId or followUp, not both');
    }
    if (!hasId && !hasSpec) return null;
    // A dismissed contradiction is terminal and carries no follow-up. This
    // check lives in the common path so the first resolve(dismissed, followUp)
    // and the alreadyDone branch (same resolution, new opKey) both refuse it.
    if (contradiction.state === 'dismissed') {
      throw new MemoryRuleError('INVALID', 'a dismissed contradiction cannot carry a follow-up question');
    }
    if (hasId) {
      linkFollowUpQuestion(tx, contradiction, request.followUpQuestionId, now);
      return request.followUpQuestionId;
    }
    if (!isPlainObject(request.followUp)) {
      throw new MemoryRuleError('INVALID', 'followUp must be a plain object');
    }
    const fields = validateFollowUpFields(request.followUp);
    return createFollowUpInTransaction(tx, contradiction, fields, now);
  }

  function openFollowUp(request) {
    return runOperation(request, CONTRADICTION_METHOD.FOLLOW_UP, (tx) => {
      if (!isNonEmptyString(request.contradictionId)) {
        throw new MemoryRuleError('INVALID', 'contradictionId must be a non-blank string');
      }
      const contradiction = tx.getContradiction(request.contradictionId);
      if (!contradiction) throw new MemoryRuleError('INVALID', 'contradictionId does not exist');
      if (contradiction.state === 'dismissed') {
        throw new MemoryRuleError('INVALID', 'a dismissed contradiction cannot open a follow-up');
      }
      const fields = validateFollowUpFields(request);
      const now = nowIso();
      const questionId = createFollowUpInTransaction(tx, contradiction, fields, now);
      return { ok: true, contradictionId: contradiction.id, followUpQuestionId: questionId };
    }, hydrateContradiction);
  }

  // -----------------------------------------------------------------------
  // resolve
  // -----------------------------------------------------------------------
  function restoreRecordState(tx, record, contradictionId, now, action, noteExtra = '') {
    const restored = restoredResolutionState(tx, record, contradictionId, now);
    const patch = { state: restored.state, updatedAt: now };
    if (restored.evaluation !== null) patch.confidence = restored.evaluation.confidence;
    const after = tx.updateRecord(record.id, patch);
    audit(
      tx,
      now,
      'her',
      action,
      'aw_record',
      record.id,
      record,
      after,
      `from=${record.state};to=${restored.state};contradictionId=${contradictionId}`
        + `;prior=${restored.desired};eligible=${restored.activeEligible}`
        + `;confidence=${record.confidence}->${after.confidence}${noteExtra}`,
    );
    return after;
  }

  function resolve(request) {
    return runOperation(request, CONTRADICTION_METHOD.RESOLVE, (tx) => {
      const resolution = request.resolution;
      if (!CONTRADICTION_RESOLUTIONS.includes(resolution)) {
        throw new MemoryRuleError(
          'INVALID',
          `resolution must be one of ${CONTRADICTION_RESOLUTIONS.join(', ')}`,
        );
      }
      if (!isNonEmptyString(request.contradictionId)) {
        throw new MemoryRuleError('INVALID', 'contradictionId must be a non-blank string');
      }
      const contradiction = tx.getContradiction(request.contradictionId);
      if (!contradiction) throw new MemoryRuleError('INVALID', 'contradictionId does not exist');
      const now = nowIso();
      const recordIds = Array.isArray(contradiction.recordIds) ? [...contradiction.recordIds] : [];
      const records = recordIds.map((id) => txtRecord(tx, id));

      // Terminal / repeated calls. Same answer -> no-op; another answer -> INVALID.
      const alreadyDone = contradiction.state !== 'open'
        || (resolution === 'needs_more' && contradiction.resolution === 'needs_more');
      if (alreadyDone) {
        const same = resolution === 'dismissed'
          ? contradiction.state === 'dismissed'
          : ((contradiction.state === 'resolved' && contradiction.resolution === resolution)
            || (resolution === 'needs_more'
              && contradiction.state === 'open'
              && contradiction.resolution === 'needs_more'));
        if (!same) {
          throw new MemoryRuleError(
            'INVALID',
            `contradiction is already ${contradiction.state}${contradiction.resolution ? ` (${contradiction.resolution})` : ''}`,
          );
        }
        const hasFollowUpId = request.followUpQuestionId !== undefined && request.followUpQuestionId !== null;
        const hasFollowUpSpec = request.followUp !== undefined && request.followUp !== null;
        if (hasFollowUpId && hasFollowUpSpec) {
          throw new MemoryRuleError('INVALID', 'pass either followUpQuestionId or followUp, not both');
        }
        if (!hasFollowUpId && !hasFollowUpSpec) {
          return { ok: true, contradictionId: contradiction.id, unchanged: true };
        }
        if (contradiction.state === 'dismissed') {
          throw new MemoryRuleError('INVALID', 'a dismissed contradiction cannot carry a follow-up question');
        }
        // Idempotent replay after a completed resolution: when the result already
        // carries that follow-up, return it and create NOTHING new. When the
        // resolved result has no follow-up, attaching a new one on replay would
        // be a side effect hidden behind `unchanged:true`, so it is deduped
        // (ignored) rather than written. A still-open needs_more contradiction
        // may add a follow-up; that IS a write, so it reports unchanged:false.
        if (isNonEmptyString(contradiction.followUpQuestionId)) {
          if (hasFollowUpId && request.followUpQuestionId !== contradiction.followUpQuestionId) {
            throw new MemoryRuleError('INVALID', 'contradiction already has a different followUpQuestionId');
          }
          return { ok: true, contradictionId: contradiction.id, unchanged: true };
        }
        if (contradiction.state !== 'open') {
          return { ok: true, contradictionId: contradiction.id, unchanged: true, deduped: true };
        }
        const followUpQuestionId = applyResolutionFollowUp(tx, contradiction.id, request, now);
        return {
          ok: true,
          contradictionId: contradiction.id,
          unchanged: false,
          ...(isNonEmptyString(followUpQuestionId) ? { followUpQuestionId } : {}),
        };
      }

      if (resolution !== 'needs_more') {
        for (const record of records) {
          if (record.state !== 'disputed') {
            throw new MemoryRuleError(
              'INVALID',
              `record ${record.id} is ${String(record.state)}, not disputed; refusing to overwrite`,
            );
          }
        }
      }

      if (resolution === 'needs_more') {
        const after = tx.updateContradiction(contradiction.id, {
          resolution: 'needs_more',
          updatedAt: now,
        });
        audit(
          tx,
          now,
          'her',
          CONTRADICTION_AUDIT.CONTRADICTION_NEEDS_MORE,
          'aw_contradiction',
          contradiction.id,
          contradiction,
          after,
          'state=open;resolution=needs_more',
        );
        applyResolutionFollowUp(tx, contradiction.id, request, now);
        return { ok: true, contradictionId: contradiction.id };
      }

      let winnerId = null;
      let retractedIds = [];
      if (resolution === 'superseded') {
        winnerId = request.winnerRecordId === undefined || request.winnerRecordId === null
          ? recordIds[0]
          : request.winnerRecordId;
        if (!isNonEmptyString(winnerId) || !recordIds.includes(winnerId)) {
          throw new MemoryRuleError('INVALID', 'winnerRecordId must be a recordId of this contradiction');
        }
        if (recordIds.length < 2) {
          throw new MemoryRuleError('INVALID', 'superseded resolution needs at least one losing record');
        }
      } else if (resolution === 'retracted') {
        if (request.retractedRecordIds === undefined || request.retractedRecordIds === null) {
          const defaultWinner = request.winnerRecordId === undefined || request.winnerRecordId === null
            ? recordIds[0]
            : request.winnerRecordId;
          if (!isNonEmptyString(defaultWinner) || !recordIds.includes(defaultWinner)) {
            throw new MemoryRuleError('INVALID', 'winnerRecordId must be a recordId of this contradiction');
          }
          retractedIds = recordIds.filter((id) => id !== defaultWinner);
        } else {
          if (
            !Array.isArray(request.retractedRecordIds)
            || request.retractedRecordIds.length === 0
            || request.retractedRecordIds.some((id) => !isNonEmptyString(id) || !recordIds.includes(id))
          ) {
            throw new MemoryRuleError(
              'INVALID',
              'retractedRecordIds must be a non-empty subset of this contradiction\u2019s recordIds',
            );
          }
          retractedIds = [...new Set(request.retractedRecordIds)];
        }
        if (retractedIds.length === 0) {
          throw new MemoryRuleError('INVALID', 'retracted resolution needs at least one retracted record');
        }
      }

      if (resolution === 'dismissed') {
        for (const record of records) {
          restoreRecordState(tx, record, contradiction.id, now, CONTRADICTION_AUDIT.RECORD_RESTORED);
        }
        const after = tx.updateContradiction(contradiction.id, {
          state: 'dismissed',
          resolution: null,
          updatedAt: now,
        });
        audit(
          tx,
          now,
          'her',
          CONTRADICTION_AUDIT.CONTRADICTION_DISMISSED,
          'aw_contradiction',
          contradiction.id,
          contradiction,
          after,
          'state=dismissed;resolution=null',
        );
      } else if (resolution === 'provisional') {
        for (const record of records) {
          const evaluation = evaluateCurrentEligibility(tx, record, now);
          const patchForProvisional = { state: 'provisional', updatedAt: now };
          if (evaluation !== null) patchForProvisional.confidence = evaluation.confidence;
          const after = tx.updateRecord(record.id, patchForProvisional);
          audit(
            tx,
            now,
            'her',
            CONTRADICTION_AUDIT.RECORD_STATE_CHANGED,
            'aw_record',
            record.id,
            record,
            after,
            `from=${record.state};to=provisional;contradictionId=${contradiction.id}`
              + `;confidence=${record.confidence}->${after.confidence}`
              + `;eligible=${evaluation !== null && evaluation.activeEligible === true}`,
          );
        }
        const after = tx.updateContradiction(contradiction.id, {
          state: 'resolved',
          resolution: 'provisional',
          updatedAt: now,
        });
        audit(
          tx,
          now,
          'her',
          CONTRADICTION_AUDIT.CONTRADICTION_RESOLVED,
          'aw_contradiction',
          contradiction.id,
          contradiction,
          after,
          'state=resolved;resolution=provisional',
        );
      } else if (resolution === 'superseded') {
        const winner = records.find((record) => record.id === winnerId);
        const losers = records.filter((record) => record.id !== winnerId);
        for (const loser of losers) {
          if (loser.supersededBy !== null && loser.supersededBy !== winnerId) {
            throw new MemoryRuleError('INVALID', `record ${loser.id} already has a different supersededBy`);
          }
        }
        let supersedesValue = winner.supersedes;
        if (supersedesValue === null || supersedesValue === undefined) {
          supersedesValue = losers[0].id;
        }
        if (!losers.some((loser) => loser.id === supersedesValue)) {
          supersedesValue = winner.supersedes; // keep an existing unrelated chain link intact
        }
        const winnerRestore = restoredResolutionState(tx, winner, contradiction.id, now);
        for (const loser of losers) {
          const after = tx.updateRecord(loser.id, {
            state: 'superseded',
            supersededBy: winnerId,
            updatedAt: now,
          });
          audit(
            tx,
            now,
            'her',
            CONTRADICTION_AUDIT.RECORD_SUPERSEDED,
            'aw_record',
            loser.id,
            loser,
            after,
            `from=disputed;to=superseded;supersededBy=${winnerId};contradictionId=${contradiction.id}`,
          );
        }
        const winnerPatch = { state: winnerRestore.state, updatedAt: now };
        if (winnerRestore.evaluation !== null) {
          winnerPatch.confidence = winnerRestore.evaluation.confidence;
        }
        if (supersedesValue !== null && supersedesValue !== undefined && supersedesValue !== winner.supersedes) {
          winnerPatch.supersedes = supersedesValue;
        }
        const after = tx.updateRecord(winner.id, winnerPatch);
        audit(
          tx,
          now,
          'her',
          CONTRADICTION_AUDIT.RECORD_RESTORED,
          'aw_record',
          winner.id,
          winner,
          after,
          `from=disputed;to=${winnerRestore.state};contradictionId=${contradiction.id};supersedes=${supersedesValue ?? ''}`
            + `;prior=${winnerRestore.desired};eligible=${winnerRestore.activeEligible}`
            + `;confidence=${winner.confidence}->${after.confidence}`,
        );
        if (winnerPatch.supersedes !== undefined) {
          audit(
            tx,
            now,
            'her',
            CONTRADICTION_AUDIT.RECORD_SUPERSEDES_LINKED,
            'aw_record',
            winner.id,
            winner,
            after,
            `supersedes=${winnerPatch.supersedes};contradictionId=${contradiction.id}`,
          );
        }
        const afterContradiction = tx.updateContradiction(contradiction.id, {
          state: 'resolved',
          resolution: 'superseded',
          updatedAt: now,
        });
        audit(
          tx,
          now,
          'her',
          CONTRADICTION_AUDIT.CONTRADICTION_RESOLVED,
          'aw_contradiction',
          contradiction.id,
          contradiction,
          afterContradiction,
          `state=resolved;resolution=superseded;winner=${winnerId}`,
        );
      } else if (resolution === 'retracted') {
        for (const record of records) {
          if (retractedIds.includes(record.id)) {
            const after = tx.updateRecord(record.id, { state: 'retracted', updatedAt: now });
            audit(
              tx,
              now,
              'her',
              CONTRADICTION_AUDIT.RECORD_RETRACTED,
              'aw_record',
              record.id,
              record,
              after,
              `from=disputed;to=retracted;contradictionId=${contradiction.id}`,
            );
          } else {
            restoreRecordState(tx, record, contradiction.id, now, CONTRADICTION_AUDIT.RECORD_RESTORED);
          }
        }
        const after = tx.updateContradiction(contradiction.id, {
          state: 'resolved',
          resolution: 'retracted',
          updatedAt: now,
        });
        audit(
          tx,
          now,
          'her',
          CONTRADICTION_AUDIT.CONTRADICTION_RESOLVED,
          'aw_contradiction',
          contradiction.id,
          contradiction,
          after,
          `state=resolved;resolution=retracted;retracted=${retractedIds.join(',')}`,
        );
      }

      applyResolutionFollowUp(tx, contradiction.id, request, now);
      return { ok: true, contradictionId: contradiction.id };
    }, hydrateContradiction);
  }

  // -----------------------------------------------------------------------
  // expiry and restore
  // -----------------------------------------------------------------------
  function hasUnreadableExpiry(record) {
    for (const field of EXPIRY_FIELDS) {
      const raw = record[field];
      if (raw === null || raw === undefined || raw === '') continue;
      try {
        toEpochMs(raw, field);
      } catch {
        return true;
      }
    }
    return false;
  }

  function expireInTransaction(tx, { now, nowMs, scope, recordIds, entry }) {
    const filter = { state: [...DISPUTABLE_RECORD_STATES] };
    if (isNonEmptyString(scope)) filter.scope = scope;
    if (isNonEmptyString(entry)) filter.entry = entry;
    if (Array.isArray(recordIds)) filter.id = recordIds;
    const candidates = typeof tx.findRecords === 'function' ? tx.findRecords(filter) : [];
    const expiredIds = [];
    const skippedIds = [];
    for (const before of candidates) {
      if (Array.isArray(recordIds) && !recordIds.includes(before.id)) continue;
      const field = dueExpiryField(before, nowMs);
      if (field === null) {
        if (hasUnreadableExpiry(before)) skippedIds.push(before.id);
        continue;
      }
      const after = tx.updateRecord(before.id, { state: 'expired', updatedAt: now });
      audit(
        tx,
        now,
        'provider',
        CONTRADICTION_AUDIT.RECORD_EXPIRED,
        'aw_record',
        before.id,
        before,
        after,
        `deadline=${field};from=${before.state};to=expired`,
      );
      expiredIds.push(before.id);
    }
    return { ok: true, expiredIds, skippedIds, scanned: candidates.length };
  }

  function expireDue(input) {
    try {
      const request = input === undefined
        ? {}
        : isPlainObject(input)
          ? input
          : { now: input };
      if (request.opKey !== undefined && !isNonEmptyString(request.opKey)) {
        throw new MemoryRuleError('INVALID', 'opKey must be a non-empty string when provided');
      }
      const now = nowIso(request.now);
      const nowMs = toEpochMs(now, 'now');
      const scope = isNonEmptyString(request.scope) ? request.scope : null;
      const entry = isNonEmptyString(request.entry) ? request.entry : null;
      if (request.entry !== undefined && request.entry !== null && entry === null) {
        throw new MemoryRuleError('INVALID', 'entry must be a non-empty string when provided');
      }
      if (entry !== null && entry !== 'curiosity' && entry !== 'anchor') {
        throw new MemoryRuleError('INVALID', 'entry must be curiosity or anchor');
      }
      let recordIds = null;
      if (request.recordIds !== undefined && request.recordIds !== null) {
        if (
          !Array.isArray(request.recordIds)
          || request.recordIds.some((id) => !isNonEmptyString(id))
        ) {
          throw new MemoryRuleError('INVALID', 'recordIds must be an array of non-blank record ids');
        }
        recordIds = [...new Set(request.recordIds)];
      }
      const payload = { now, scope, entry, recordIds };
      // A sweep is a read-current-state operation: the same `now` can see new
      // due rows after another write. An implicit sweep must therefore not
      // replay an old receipt — every implicit sweep gets its own fresh key
      // (the transition itself is idempotent: already-expired rows are skipped).
      const opKey = isNonEmptyString(request.opKey)
        ? request.opKey
        : `${CONTRADICTION_METHOD.EXPIRE}:auto:${nextId('expire')}`;
      let outcome;
      try {
        outcome = repository.executeOperation(
          {
            opKey,
            method: CONTRADICTION_METHOD.EXPIRE,
            payload,
            at: now,
            summarizeResult: summarizeExpire,
          },
          (tx) => {
            const scan = expireInTransaction(tx, { now, nowMs, scope, recordIds, entry });
            if (scan.expiredIds.length === 0) throw new NoChangeRollback(scan);
            return scan;
          },
        );
      } catch (error) {
        if (error instanceof NoChangeRollback) return { ...error.result, replayed: false };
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
      return { ...failure(code, error?.message ?? String(error)), expiredIds: [], skippedIds: [], scanned: 0, replayed: false };
    }
  }

  function restore(request) {
    return runOperation(request, CONTRADICTION_METHOD.RESTORE, (tx) => {
      if (!isNonEmptyString(request.recordId)) {
        throw new MemoryRuleError('INVALID', 'recordId must be a non-blank string');
      }
      const record = tx.getRecord(request.recordId);
      if (!record) throw new MemoryRuleError('INVALID', 'recordId does not exist');
      let targetState = request.state === undefined ? 'provisional' : request.state;
      if (!RESTORABLE_RECORD_STATES.includes(targetState)) {
        throw new MemoryRuleError('INVALID', 'state must be active or provisional');
      }
      if (record.state !== 'expired') {
        if (record.state === targetState) {
          return { ok: true, recordId: record.id, unchanged: true };
        }
        throw new MemoryRuleError('INVALID', `restore only applies to expired records (state=${String(record.state)})`);
      }
      const now = nowIso();
      const nowMs = toEpochMs(now, 'now');
      // R7-4: only genuinely NEW, same-question, active and un-stale Evidence
      // may act as the review signal. An already-linked or foreign/stale row
      // is not "new evidence" and is rejected (not silently ignored).
      const existingLinks = typeof tx.listRecordEvidence === 'function'
        ? tx.listRecordEvidence(record.id)
        : [];
      let evidenceIds = [];
      if (request.evidenceIds !== undefined && request.evidenceIds !== null) {
        if (
          !Array.isArray(request.evidenceIds)
          || request.evidenceIds.some((id) => !isNonEmptyString(id))
        ) {
          throw new MemoryRuleError('INVALID', 'evidenceIds must be an array of non-blank ids');
        }
        evidenceIds = [...new Set(request.evidenceIds)];
        for (const evidenceId of evidenceIds) {
          if (existingLinks.includes(evidenceId)) {
            throw new MemoryRuleError(
              'INVALID',
              `evidenceId ${JSON.stringify(evidenceId)} is already linked to this record and is not new evidence`,
            );
          }
          const evidence = typeof tx.getEvidence === 'function' ? tx.getEvidence(evidenceId) : null;
          if (!evidence) {
            throw new MemoryRuleError('INVALID', `evidenceId ${JSON.stringify(evidenceId)} does not exist`);
          }
          if (evidence.questionId !== record.fromQuestionId) {
            throw new MemoryRuleError(
              'INVALID',
              `evidenceId ${JSON.stringify(evidenceId)} belongs to another question`,
            );
          }
          if (evidence.state !== undefined && evidence.state !== 'active') {
            throw new MemoryRuleError('INVALID', `evidenceId ${JSON.stringify(evidenceId)} is not active`);
          }
          if (
            evidence.staleAt !== undefined
            && evidence.staleAt !== null
            && evidence.staleAt !== ''
          ) {
            let staleMs;
            try {
              staleMs = toEpochMs(evidence.staleAt, 'staleAt');
            } catch {
              throw new MemoryRuleError(
                'INVALID',
                `evidenceId ${JSON.stringify(evidenceId)} has an unreadable staleAt`,
              );
            }
            if (staleMs <= nowMs) {
              throw new MemoryRuleError('INVALID', `evidenceId ${JSON.stringify(evidenceId)} is stale`);
            }
          }
        }
      }
      const reviewSignal = request.reviewed === true
        || isNonEmptyString(request.reviewRef)
        || evidenceIds.length > 0;
      if (!reviewSignal) {
        throw new MemoryRuleError(
          'INVALID',
          'restore requires a review signal: reviewed=true, reviewRef, or new evidenceIds',
        );
      }
      if (evidenceIds.length > 0 && typeof tx.linkRecordEvidence === 'function') {
        tx.linkRecordEvidence(record.id, evidenceIds);
      }
      // R7-3: re-run the SAME server-side confidence rule on the CURRENT
      // evidence set (old links + newly linked rows). `reviewed` is only a
      // signal that review happened; it never substitutes for the active
      // eligibility threshold. If active is not earned, restore clamps to
      // provisional. `now` lets staleAt / state filters reject expired rows.
      const evaluation = evaluateCurrentEligibility(tx, record, now);
      const activeEligible = evaluation !== null && evaluation.activeEligible === true;
      if (targetState === 'active' && !activeEligible) targetState = 'provisional';
      const patch = { state: targetState, updatedAt: now };
      if (evaluation !== null) patch.confidence = evaluation.confidence;
      const renewedFields = [];
      for (const field of EXPIRY_FIELDS) {
        if (hasOwn(request, field) && request[field] !== undefined) {
          if (request[field] === null) {
            patch[field] = null;
            renewedFields.push(`${field}=null`);
          } else {
            const value = toIsoTime(request[field], field);
            if (toEpochMs(value, field) <= nowMs) {
              throw new MemoryRuleError('INVALID', `${field} must be in the future to renew it`);
            }
            patch[field] = value;
            renewedFields.push(`${field}=renewed`);
          }
        } else {
          const current = record[field];
          if (current !== null && current !== undefined && current !== '') {
            let currentMs = null;
            try {
              currentMs = toEpochMs(current, field);
            } catch {
              currentMs = null;
            }
            if (currentMs !== null && currentMs <= nowMs) {
              patch[field] = null;
              renewedFields.push(`${field}=cleared`);
            }
          }
        }
      }
      const after = tx.updateRecord(record.id, patch);
      audit(
        tx,
        now,
        'her',
        CONTRADICTION_AUDIT.RECORD_RESTORED,
        'aw_record',
        record.id,
        record,
        after,
        `from=expired;to=${targetState};reviewed=${request.reviewed === true};renewed=${renewedFields.join(',')};evidence=${evidenceIds.length};requested=${request.state === undefined ? 'provisional' : request.state};eligible=${activeEligible}`,
      );
      return { ok: true, recordId: record.id };
    }, hydrateRecordResult);
  }

  // -----------------------------------------------------------------------
  // supersede (standalone correction chain)
  // -----------------------------------------------------------------------
  function supersede(request) {
    return runOperation(request, CONTRADICTION_METHOD.SUPERSEDE, (tx) => {
      const oldId = request.recordId;
      const newId = request.supersededBy;
      if (!isNonEmptyString(oldId)) throw new MemoryRuleError('INVALID', 'recordId must be a non-blank string');
      if (!isNonEmptyString(newId)) throw new MemoryRuleError('INVALID', 'supersededBy must be a non-blank string');
      if (oldId === newId) throw new MemoryRuleError('INVALID', 'a record cannot supersede itself');
      const oldRecord = tx.getRecord(oldId);
      const newRecord = tx.getRecord(newId);
      if (!oldRecord) throw new MemoryRuleError('INVALID', 'recordId does not exist');
      if (!newRecord) throw new MemoryRuleError('INVALID', 'supersededBy record does not exist');
      if (oldRecord.state === 'superseded') {
        if (oldRecord.supersededBy === newId) {
          return { ok: true, recordId: oldId, supersededBy: newId, unchanged: true };
        }
        throw new MemoryRuleError('INVALID', 'record is already superseded by another record');
      }
      // R7-6: a disputed record must leave disputed through contradiction
      // resolution; standalone supersede must not tear an open contradiction
      // (resolve requires every side to still be disputed, so that state
      // would be permanently stuck).
      if (oldRecord.state === 'disputed' || newRecord.state === 'disputed') {
        throw new MemoryRuleError(
          'INVALID',
          'disputed records must leave disputed through contradiction resolution, not standalone supersede',
        );
      }
      if (typeof tx.findContradictions === 'function') {
        const open = tx.findContradictions({ state: 'open' });
        const inOpenContradiction = (recordId) => open.some((row) => (
          Array.isArray(row.recordIds) && row.recordIds.includes(recordId)
        ));
        if (inOpenContradiction(oldRecord.id) || inOpenContradiction(newRecord.id)) {
          throw new MemoryRuleError(
            'INVALID',
            'a record in an open contradiction cannot be superseded outside resolve',
          );
        }
      }
      if (!['active', 'provisional', 'expired'].includes(oldRecord.state)) {
        throw new MemoryRuleError('INVALID', `a ${String(oldRecord.state)} record cannot be superseded`);
      }
      if (!['active', 'provisional'].includes(newRecord.state)) {
        throw new MemoryRuleError('INVALID', `supersededBy record state ${String(newRecord.state)} cannot be a successor`);
      }
      if (oldRecord.supersededBy !== null && oldRecord.supersededBy !== undefined && oldRecord.supersededBy !== newId) {
        throw new MemoryRuleError('INVALID', 'record already has a different supersededBy');
      }
      if (newRecord.supersedes !== null && newRecord.supersedes !== undefined && newRecord.supersedes !== oldId) {
        throw new MemoryRuleError('INVALID', 'supersededBy record already supersedes another record');
      }
      // Reject a cycle along either existing chain.
      let cursor = newRecord;
      let supersedesCursor = oldRecord;
      for (let hops = 0; hops < 1000 && supersedesCursor; hops += 1) {
        if (hops > 0 && supersedesCursor.id === newRecord.id) {
          throw new MemoryRuleError('INVALID', 'supersede would create a cycle');
        }
        if (!isNonEmptyString(supersedesCursor.supersedes)) break;
        supersedesCursor = tx.getRecord(supersedesCursor.supersedes);
      }
      for (let hops = 0; hops < 1000 && cursor; hops += 1) {
        if (cursor.id === oldId && hops > 0) {
          throw new MemoryRuleError('INVALID', 'supersede would create a cycle');
        }
        if (!isNonEmptyString(cursor.supersededBy)) break;
        cursor = tx.getRecord(cursor.supersededBy);
      }
      const now = nowIso();
      const afterOld = tx.updateRecord(oldRecord.id, {
        state: 'superseded',
        supersededBy: newRecord.id,
        updatedAt: now,
      });
      audit(
        tx,
        now,
        'her',
        CONTRADICTION_AUDIT.RECORD_SUPERSEDED,
        'aw_record',
        oldRecord.id,
        oldRecord,
        afterOld,
        `from=${oldRecord.state};to=superseded;supersededBy=${newRecord.id}`,
      );
      if (newRecord.supersedes !== oldRecord.id) {
        const afterNew = tx.updateRecord(newRecord.id, {
          supersedes: oldRecord.id,
          updatedAt: now,
        });
        audit(
          tx,
          now,
          'her',
          CONTRADICTION_AUDIT.RECORD_SUPERSEDES_LINKED,
          'aw_record',
          newRecord.id,
          newRecord,
          afterNew,
          `supersedes=${oldRecord.id}`,
        );
      }
      return { ok: true, recordId: oldId, supersededBy: newId };
    }, hydrateRecordResult);
  }

  return Object.freeze({
    open,
    resolve,
    openFollowUp,
    expireDue,
    restore,
    supersede,
    getContradiction: (id) => repository.getContradiction(id),
    listContradictions: (filter = {}) => repository.findContradictions(filter),
    method: CONTRADICTION_METHOD,
    auditActions: CONTRADICTION_AUDIT,
    policyVersion,
  });
}
