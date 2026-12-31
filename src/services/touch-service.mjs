/**
 * M15-02 — curiosity_touch contract binding (owner:desk local layer).
 *
 * Design v1.1 §2 I3 / §4.2 / §6 + architecture §4.C / §5:
 *   - `curiosity_touch` is the explicit, her-only touch entry. The provider
 *     surface name is the provider-private tool `assocweave_touch`
 *     (manifest.tools proposal + handle.internal alias below).
 *   - Time always comes from provider `now`; a caller-supplied `at` is
 *     rejected (AT_NOT_ACCEPTED).
 *   - success must be strictly true to apply; success requires sourceRef.
 *   - via ∈ {explore, self_recall}. self_recall is refused when the record id
 *     is in this turn's injectedRecordIds (= projection shownRecordIds).
 *     explore requires an inquiryId or evidenceId that is in this turn's
 *     context (inquiryIds / evidenceIds sets supplied by the provider).
 *   - attestation: self_recall → self_report, explore → instrumented.
 *   - success=false still gets an audit (and one aw_touch row with
 *     success=0) but changes no time / count / state.
 *   - applied success: curiosityState='fresh', lastTouchedAt=now,
 *     touchCount+1, touchKinds.append(via); only those lifecycle fields (and
 *     updatedAt) change. confidence / evidence / herWords etc. stay.
 *   - A successful self_recall with associationId strengthens that existing
 *     AssociationEdge only (coActivationCount+1, lastActivatedAt=now,
 *     strength ↑ by an explicit engineering policy; never creates an edge).
 *
 * Idempotency (design §6, M15-02 "attemptId 级 opKey"):
 *   The caller passes `attemptId` (one logical attempt; not an inquiryId and
 *   not a content hash). The touch opKey is
 *     JSON.stringify([ownerId, sessionId, 'curiosity_touch', attemptId])
 *   — the same unambiguous shape as repository.buildOpKey. Retried
 *   transport/retry with the same attemptId and same payload replays the
 *   stored safe receipt exactly once: no second touch row / count / audit.
 *   Same opKey with a different payload → `{ok:false, code:'STALE'}`.
 *   An explicit `opKey` is also accepted for the internal design-shaped API.
 *   `ownerId` comes from the provider descriptor (options.ownerId), never
 *   from caller request fields.
 *
 * Store port (Repository-compatible, all synchronous):
 *   getRecord, updateRecord, insertTouch, insertAudit, executeOperation,
 *   getAssociationEdge, updateAssociationEdge, getInquiry/getEvidence (FK
 *   rows must exist for inquiryId / evidenceId), getTombstone optional.
 *
 * Result (flat, JSON-safe; safe receipt contains only ids/enums/numbers):
 *   success: { ok:true, applied:true, recordId, touchId, via, attestation,
 *              curiosityState, lastTouchedAt, touchCount, touchKinds,
 *              associationId?, associationApplied?, replayed }
 *   normal rejection: { ok:true, applied:false, code, recordId,
 *              curiosityState, lastTouchedAt, touchCount, touchKinds,
 *              touchId? (only for explicit success=false), attestation?, replayed }
 *   input error: { ok:false, code:'INVALID'|'AT_NOT_ACCEPTED'|'STALE'|'UNAVAILABLE', ... }
 *
 * `ok` means "the touch state machine processed the call"; callers must
 * check `applied === true` before treating a touch as effective. (This
 * mirrors core applyCuriosityTouch's applied flag.)
 */

import { createHash, randomUUID } from 'node:crypto';
import { POLICY_VERSION, TOUCH_ATTESTATION, TOUCH_VIA } from '../core/constants.mjs';
import { MemoryRuleError } from '../core/errors.mjs';
import { applyCuriosityTouch } from '../core/lifecycle.mjs';
import { stableStringify } from '../core/idempotency.mjs';
import { toIsoTime } from '../core/time.mjs';

export const CURIOSITY_TOUCH_METHOD = 'curiosity_touch';
export const CURIOSITY_TOUCH_TOOL = 'assocweave_touch';

/** Audit actions written by this service (ids/hashes/enums only, no bodies). */
export const TOUCH_SERVICE_AUDIT = Object.freeze({
  APPLIED: 'curiosity_touch_applied',
  REJECTED: 'curiosity_touch_rejected',
  ASSOCIATION_STRENGTHENED: 'association_edge_strengthened',
});

/**
 * Explicit engineering policy for the design's "按策略提升 strength" (the
 * design leaves the curve TBD): close 25% of the remaining headroom, cap 1.
 * The original value is never lowered.
 */
export function strengthenedAssociationStrength(previousStrength) {
  const value = Number.isFinite(previousStrength) ? previousStrength : 0.5;
  const bounded = Math.min(1, Math.max(0, value));
  return Math.min(1, Math.round((bounded + (1 - bounded) * 0.25) * 1e6) / 1e6);
}

/**
 * attemptId → opKey (design: ownerId + sessionId + method + attemptId).
 * Uses the same JSON-array encoding as repository.buildOpKey so the parts
 * can never collide across separators.
 */
export function buildTouchAttemptOpKey({ ownerId, sessionId, attemptId } = {}) {
  for (const [name, value] of Object.entries({ ownerId, sessionId, attemptId })) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new MemoryRuleError('INVALID', `curiosity_touch opKey: ${name} must be a non-empty string`);
    }
  }
  return JSON.stringify([ownerId, sessionId, CURIOSITY_TOUCH_METHOD, attemptId]);
}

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
  return value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function';
}

function sha256(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function idArray(value) {
  if (value === null || value === undefined) return [];
  if (value instanceof Set) return [...value].filter(isNonEmptyString);
  if (!Array.isArray(value)) return [];
  return value.filter(isNonEmptyString);
}

function normalizedContext(request, field) {
  const direct = idArray(request[field]);
  const turn = isPlainObject(request.turnContext) ? idArray(request.turnContext[field]) : [];
  return [...new Set([...direct, ...turn])].sort();
}

// Kept as an explicit whitelist: this is the whole safe receipt persisted in
// aw_idempotency.result_json (ids / enums / numbers / booleans only).
const RECEIPT_KEYS = Object.freeze([
  'ok', 'applied', 'code', 'recordId', 'touchId', 'via', 'attestation',
  'curiosityState', 'lastTouchedAt', 'touchCount', 'touchKinds',
  'associationId', 'associationApplied',
]);

function summarizeTouchResult(result) {
  const summary = {};
  for (const key of RECEIPT_KEYS) {
    if (result && result[key] !== undefined) summary[key] = result[key];
  }
  return summary;
}

function touchFailure(code, detail) {
  return {
    ok: false,
    code,
    ...(detail === undefined ? {} : { detail }),
    applied: false,
    replayed: false,
  };
}

function lifecycleSnapshot(record) {
  return {
    curiosityState: record.curiosityState ?? null,
    lastTouchedAt: record.lastTouchedAt ?? null,
    touchCount: record.touchCount ?? 0,
    touchKinds: Array.isArray(record.touchKinds) ? [...record.touchKinds] : [],
  };
}

function lifecycleHash(record) {
  const snapshot = lifecycleSnapshot(record);
  return sha256(snapshot);
}

/**
 * @param {{ store?: object, repository?: object, now?: Function|unknown,
 *           newId?: Function, policyVersion?: string, ownerId?: string }} options
 */
export function createTouchService(options = {}) {
  const opts = options ?? {};
  const store = opts.store ?? opts.repository;
  if (
    store === null
    || typeof store !== 'object'
    || typeof store.getRecord !== 'function'
    || typeof store.updateRecord !== 'function'
    || typeof store.insertTouch !== 'function'
    || typeof store.insertAudit !== 'function'
    || typeof store.executeOperation !== 'function'
  ) {
    throw new MemoryRuleError(
      'INVALID',
      'createTouchService: store port with getRecord/updateRecord/insertTouch/insertAudit/executeOperation is required',
    );
  }
  const nowOption = opts.now;
  const policyVersion = opts.policyVersion ?? POLICY_VERSION;
  const ownerId = isNonEmptyString(opts.ownerId) ? opts.ownerId : null;
  const idFactory = opts.newId ?? ((prefix) => `${prefix}_${randomUUID()}`);

  function nextId(prefix) {
    const id = idFactory(prefix);
    if (!isNonEmptyString(id)) throw new MemoryRuleError('INVALID', `newId(${prefix}) returned an empty id`);
    return id;
  }

  function nowIso() {
    const raw = typeof nowOption === 'function' ? nowOption() : (nowOption ?? new Date());
    return toIsoTime(raw, 'now');
  }

  function resolveOpKey(request) {
    if (hasOwn(request, 'opKey') && request.opKey !== undefined) {
      if (!isNonEmptyString(request.opKey)) {
        throw new MemoryRuleError('INVALID', 'curiosity_touch: opKey must be a non-empty string');
      }
      return request.opKey;
    }
    if (!isNonEmptyString(request.attemptId)) {
      throw new MemoryRuleError('INVALID', 'curiosity_touch: attemptId (or opKey) is required');
    }
    if (!isNonEmptyString(request.sessionId)) {
      throw new MemoryRuleError('INVALID', 'curiosity_touch: sessionId is required with attemptId');
    }
    if (ownerId === null) {
      throw new MemoryRuleError('INVALID', 'curiosity_touch: ownerId is not configured');
    }
    return buildTouchAttemptOpKey({ ownerId, sessionId: request.sessionId, attemptId: request.attemptId });
  }

  function payloadOf(request) {
    // The logical payload of the touch action (what the caller asked for).
    // Provider-derived turn context (injectedRecordIds / inquiryIds /
    // evidenceIds) is state, not caller input, and is deliberately NOT in
    // this hash: a transport retry with the same attemptId must replay.
    const payload = {};
    for (const key of [
      'recordId', 'via', 'success', 'sourceRef', 'inquiryId', 'evidenceId',
      'associationId', 'questionId',
    ]) {
      if (hasOwn(request, key) && request[key] !== undefined) payload[key] = request[key];
    }
    return payload;
  }

  function auditRow(at, action, objectId, beforeHash, afterHash, note, objectType = 'aw_record') {
    return {
      id: nextId('audit'),
      at,
      actor: 'her',
      action,
      objectType,
      objectId,
      beforeHash: beforeHash ?? null,
      afterHash: afterHash ?? null,
      policyVersion,
      note: note ?? null,
    };
  }

  function touchForCore(request, opKey) {
    const touch = {
      via: request.via,
      success: request.success,
      opKey,
    };
    for (const key of ['sourceRef', 'inquiryId', 'evidenceId', 'questionId']) {
      if (hasOwn(request, key) && request[key] !== undefined) touch[key] = request[key];
    }
    return touch;
  }

  function touchRow(request, { id, recordId, now, opKey, success, attestation }) {
    const row = {
      id,
      recordId,
      via: request.via,
      success,
      attestation,
      at: now,
      opKey,
      createdAt: now,
      updatedAt: now,
    };
    if (isNonEmptyString(request.sourceRef)) row.sourceRef = request.sourceRef;
    if (isNonEmptyString(request.questionId)) row.questionId = request.questionId;
    if (isNonEmptyString(request.inquiryId)) row.inquiryId = request.inquiryId;
    if (isNonEmptyString(request.evidenceId)) row.evidenceId = request.evidenceId;
    return row;
  }

  function applyInTransaction(tx, request, opKey, context, now) {
    const recordId = request.recordId;
    const record = tx.getRecord(recordId);
    if (!record) {
      // R5-F5: a missing record is a transient input error. Throw inside the
      // executeOperation callback so the placeholder/idempotency row is rolled
      // back and the SAME attemptId can be retried after the record exists.
      throw new MemoryRuleError('INVALID', 'curiosity_touch: record not found');
    }

    // R5-F4: aw_touch has FKs to aw_inquiry / aw_evidence / aw_question. An
    // id that has no row must never turn the touch into a SQL error with no
    // audit. An explore relying on a nonexistent inquiry/evidence is a rule
    // rejection (with audit); other optional ids are simply not stored.
    const inquiryRowExists = !isNonEmptyString(request.inquiryId)
      || typeof tx.getInquiry !== 'function'
      || Boolean(tx.getInquiry(request.inquiryId));
    const evidenceRowExists = !isNonEmptyString(request.evidenceId)
      || typeof tx.getEvidence !== 'function'
      || Boolean(tx.getEvidence(request.evidenceId));
    const questionRowExists = !isNonEmptyString(request.questionId)
      || typeof tx.getQuestion !== 'function'
      || Boolean(tx.getQuestion(request.questionId));
    const storedRequest = {
      ...request,
      questionId: questionRowExists ? request.questionId : undefined,
      inquiryId: inquiryRowExists ? request.inquiryId : undefined,
      evidenceId: evidenceRowExists ? request.evidenceId : undefined,
    };

    const beforeHash = lifecycleHash(record);
    const outcome = applyCuriosityTouch(record, touchForCore(request, opKey), {
      now,
      injectedRecordIds: context.injectedRecordIds,
      inquiryIds: context.inquiryIds,
      evidenceIds: context.evidenceIds,
    });

    let rejectionCode = outcome.applied ? null : outcome.code;
    if (outcome.applied && request.via === 'explore') {
      if (!inquiryRowExists) rejectionCode = 'INQUIRY_NOT_IN_CONTEXT';
      else if (!evidenceRowExists) rejectionCode = 'EVIDENCE_NOT_IN_CONTEXT';
    }

    if (rejectionCode !== null) {
      const viaValid = TOUCH_VIA.includes(request.via);
      const attestation = viaValid
        ? (request.via === 'self_recall'
          ? TOUCH_ATTESTATION.SELF_REPORT
          : TOUCH_ATTESTATION.INSTRUMENTED)
        : undefined;

      let touchId;
      // "success=false 也存 Touch 供审计，但 applied=false，不改时间" —
      // only a valid via can satisfy aw_touch's CHECK; other rejections get
      // an audit row only (invalid via / missing sourceRef / injected etc.).
      if (request.success !== true && viaValid) {
        touchId = nextId('touch');
        tx.insertTouch(touchRow(storedRequest, {
          id: touchId,
          recordId,
          now,
          opKey,
          success: false,
          attestation,
        }));
      }

      tx.insertAudit(auditRow(
        now,
        TOUCH_SERVICE_AUDIT.REJECTED,
        recordId,
        beforeHash,
        beforeHash,
        `code=${rejectionCode}${viaValid ? `;via=${request.via}` : ''}`,
      ));

      return {
        ok: true,
        applied: false,
        code: rejectionCode,
        recordId,
        ...(touchId === undefined ? {} : { touchId }),
        ...(viaValid ? { via: request.via, attestation } : {}),
        ...lifecycleSnapshot(record),
      };
    }

    // Applied: only the curiosity lifecycle fields + updatedAt change.
    tx.updateRecord(recordId, {
      curiosityState: outcome.record.curiosityState,
      lastTouchedAt: outcome.record.lastTouchedAt,
      touchCount: outcome.record.touchCount,
      touchKinds: outcome.record.touchKinds,
      updatedAt: outcome.record.updatedAt,
    });

    const touchId = nextId('touch');
    tx.insertTouch(touchRow(storedRequest, {
      id: touchId,
      recordId,
      now,
      opKey,
      success: true,
      attestation: outcome.attestation,
    }));

    tx.insertAudit(auditRow(
      now,
      TOUCH_SERVICE_AUDIT.APPLIED,
      recordId,
      beforeHash,
      lifecycleHash(outcome.record),
      `via=${request.via};attestation=${outcome.attestation}`,
    ));

    let associationId;
    let associationApplied = false;
    if (
      request.via === 'self_recall'
      && isNonEmptyString(request.associationId)
      && typeof tx.getAssociationEdge === 'function'
      && typeof tx.updateAssociationEdge === 'function'
    ) {
      associationId = request.associationId;
      const edge = tx.getAssociationEdge(associationId);
      if (edge && (edge.fromRecordId === recordId || edge.toRecordId === recordId)) {
        const previousStrength = Number.isFinite(edge.strength) ? edge.strength : 0.5;
        const nextStrength = strengthenedAssociationStrength(previousStrength);
        const previousCount = Number.isFinite(edge.coActivationCount) ? edge.coActivationCount : 0;
        tx.updateAssociationEdge(associationId, {
          coActivationCount: previousCount + 1,
          lastActivatedAt: now,
          strength: nextStrength,
          updatedAt: now,
        });
        associationApplied = true;
        tx.insertAudit(auditRow(
          now,
          TOUCH_SERVICE_AUDIT.ASSOCIATION_STRENGTHENED,
          associationId,
          sha256({ strength: previousStrength, coActivationCount: previousCount }),
          sha256({ strength: nextStrength, coActivationCount: previousCount + 1 }),
          `recordId=${recordId}`,
          'aw_association_edge',
        ));
      }
      // Missing edge: never create one (only an existing edge can be
      // strengthened); the touch itself still applies.
    }

    return {
      ok: true,
      applied: true,
      recordId,
      touchId,
      via: request.via,
      attestation: outcome.attestation,
      ...lifecycleSnapshot(outcome.record),
      ...(associationId === undefined ? {} : { associationId }),
      ...(associationId === undefined ? {} : { associationApplied }),
    };
  }

  /**
   * @param {object} request
   * @returns {object} flat result — check `applied === true`.
   */
  function curiosityTouch(request) {
    try {
      if (!isPlainObject(request)) {
        throw new MemoryRuleError('INVALID', 'curiosity_touch: request must be a plain object');
      }
      if (hasOwn(request, 'at')) {
        return touchFailure('AT_NOT_ACCEPTED', 'touch.at is not accepted; the time always comes from provider now');
      }
      if (!isNonEmptyString(request.recordId)) {
        throw new MemoryRuleError('INVALID', 'curiosity_touch: recordId must be a non-empty string');
      }

      const opKey = resolveOpKey(request);
      const now = nowIso();
      const payload = payloadOf(request);
      const context = {
        injectedRecordIds: normalizedContext(request, 'injectedRecordIds'),
        inquiryIds: normalizedContext(request, 'inquiryIds'),
        evidenceIds: normalizedContext(request, 'evidenceIds'),
      };

      const outcome = store.executeOperation(
        {
          opKey,
          method: CURIOSITY_TOUCH_METHOD,
          payload,
          at: now,
          summarizeResult: summarizeTouchResult,
        },
        (tx) => applyInTransaction(tx, request, opKey, context, now),
      );
      if (isThenable(outcome)) {
        throw new MemoryRuleError('UNAVAILABLE', 'curiosity_touch: store.executeOperation must be synchronous');
      }
      if (!isPlainObject(outcome) || !isPlainObject(outcome.result)) {
        throw new MemoryRuleError('UNAVAILABLE', 'curiosity_touch: store.executeOperation returned an invalid result');
      }
      return { ...outcome.result, replayed: outcome.replayed === true };
    } catch (error) {
      const rawCode = typeof error?.code === 'string' && error.code.length > 0 ? error.code : null;
      const code = rawCode === 'INVALID' || rawCode === 'STALE' || rawCode === 'UNAVAILABLE'
        ? rawCode
        : 'UNAVAILABLE';
      return touchFailure(code, error?.message ?? String(error));
    }
  }

  const service = {
    curiosityTouch,
    curiosity_touch: curiosityTouch,
    method: CURIOSITY_TOUCH_METHOD,
    tool: CURIOSITY_TOUCH_TOOL,
    ownerId,
  };
  return Object.freeze(service);
}
