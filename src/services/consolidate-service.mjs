/**
 * M2-01 — consolidate gate + rollback (isolated local implementation).
 *
 * Design v1.1 constraints (architecture §2 / design §3.2 / task M2-01):
 *   - consolidate only dedupes, merges, expires, supersedes and lands a
 *     `Contradiction.resolution`; it never creates a new fact, never raises
 *     `confidence`, never creates or strengthens an `AssociationEdge`, never
 *     touches a record (aw_touch, touchCount, lastTouchedAt, curiosityState,
 *     storage/retrieval strength all stay as they were), and never writes a
 *     `beliefs` table (there is none).
 *   - every group keeps its original herWords and every original evidence
 *     link. A merge keeps the survivor's herWords byte-for-byte untouched,
 *     the absorbed rows keep their own herWords/evidence and only flip
 *     state=superseded + supersededBy. All evidence from the absorbed rows is
 *     additionally linked to the survivor (the join rows are additive; the
 *     original links stay in place). No text is re-synthesised and confidence
 *     is not recalculated.
 *   - one apply is ONE `Repository.executeOperation` transaction: any failure
 *     rolls back every state change, every audit row, the change-set ledger
 *     and the revision bump. Nothing half-applied survives.
 *   - dry-run performs the same validation/planning inside a SQLite
 *     transaction that is always rolled back (the caller sees only the
 *     preview). It leaves no row, no audit, no idempotency placeholder and no
 *     revision change behind.
 *   - rollback restores only the latest still-applied change set (LIFO) after
 *     checking both the current revision and the current row states, and the
 *     same authorization generation/owner/session recorded at apply time.
 *     Unknown/diverged state is refused with STALE and nothing is written.
 *     Forgotten records (cleanup tombstones) are never revived or edited.
 *   - idempotency uses the repository opKey envelope: same opKey + same
 *     payload replays the stored receipt without repeating effects; same
 *     opKey + another payload is STALE. A plan also carries the `baseRevision`
 *     returned by `dryRun`; any intervening apply/rollback makes it STALE.
 *
 * Public API — `createConsolidateService({repository, ...})`:
 *   dryRun(plan)                     -> { ok:true, dryRun:true, revision,
 *                                         planHash, actions, changes, merged,
 *                                         mergedGroups, expired, superseded,
 *                                         contradictions, counts }
 *   apply(plan)                      -> { ok:true, changeSetId, revision,
 *                                         replayed, changeSet, merged, ... }
 *   rollback(changeSetId | request)  -> { ok:true, changeSetId, revision,
 *                                         replayed, restored, changeSet, ... }
 *   getChangeSet(id) / listChangeSets() / getRevision() / verifyChangeSet(id)
 *
 * `plan`:
 *   {
 *     opKey,                         // required for apply only
 *     ownerId, sessionId, channelId, generation,   // auth identity
 *     context: { channelId },        // channelId alternate
 *     baseRevision,                  // dryRun().revision, required by apply
 *     recordIds?,                    // optional allow-list (design field): every
 *                                    // changed record must be inside this window
 *     now,                           // optional ISO time (else service clock)
 *     actions: [ ... ]
 *   }
 * Actions:
 *   { type:'merge', keepId, memberIds:[...] }   (alias: dedupe; survivorId)
 *   { type:'expire', recordId | recordIds:[...] }
 *   { type:'supersede', recordId, supersededBy }
 *   { type:'resolveContradiction', contradictionId, resolution,
 *     winnerRecordId?, retractedRecordIds? }
 *   resolution ∈ superseded | provisional | retracted | needs_more | dismissed.
 *   `resolveContradiction` only lands an existing contradiction; it never
 *   creates a follow-up question or any other row.
 *
 * rollback request form: `rollback(changeSetId, { ownerId, sessionId, channelId,
 * generation, opKey?, revision?, now? })`. `revision` is the current
 * consolidation revision the caller observed; if given it must match.
 * An omitted `opKey` gets a fresh auto key (so a bare second rollback is a
 * harmless `alreadyRolledBack` no-op; pass the same opKey to replay).
 *
 * Permission generation: identity is re-checked on every call (isEnabled /
 * authorize / ownerId / sessionId / channelId=owner:desk). Callers either pass
 * a `generation` token with each request or configure
 * `createConsolidateService({ generation: () => currentToken, authorize })`;
 * a token mismatch is NOT_OWNER. Rollback additionally requires the recorded
 * generation to still be the current one (the old authorization epoch cannot
 * undo through a newer grant).
 *
 * Change-set ledger: stored in `aw_meta` under
 *   consolidate.revision                (monotonic integer string, starts 0)
 *   consolidate.last_change_set_id
 *   consolidate.change_set.<changeSetId>
 * It stores ids, enum snapshots and sha256 digests only — never herWords,
 * gist, quote or any other body text (so cleanup/deletion_residual and the
 * no-body-in-receipt rule stay intact). No new schema table / migration.
 */

import { createHash, randomUUID } from 'node:crypto';
import { POLICY_VERSION } from '../core/constants.mjs';
import { MemoryRuleError } from '../core/errors.mjs';
import { stableStringify } from '../core/idempotency.mjs';
import { toEpochMs, toIsoTime } from '../core/time.mjs';
import { CONTRADICTION_AUDIT } from './contradiction-service.mjs';
import { evaluateRecordEligibility } from './evidence-lifecycle.mjs';

/** executeOperation method names (opKey namespace). */
export const CONSOLIDATE_METHOD = Object.freeze({
  APPLY: 'consolidate_apply',
  ROLLBACK: 'consolidate_rollback',
});

/** Audit actions written by this service (notes carry ids/enums only). */
export const CONSOLIDATE_AUDIT = Object.freeze({
  CHANGE_SET_APPLIED: 'consolidate_change_set_applied',
  CHANGE_SET_ROLLED_BACK: 'consolidate_change_set_rolled_back',
  RECORD_MERGED: 'consolidate_record_merged',
  RECORD_EVIDENCE_LINKED: 'consolidate_record_evidence_linked',
  RECORD_EVIDENCE_UNLINKED: 'consolidate_record_evidence_unlinked',
  RECORD_EXPIRED: 'consolidate_record_expired',
  RECORD_SUPERSEDED: 'consolidate_record_superseded',
  RECORD_SUPERSEDES_LINKED: 'consolidate_record_supersedes_linked',
  RECORD_RESTORED: 'consolidate_record_restored',
  RECORD_RETRACTED: 'consolidate_record_retracted',
  RECORD_STATE_CHANGED: 'consolidate_record_state_changed',
  CONTRADICTION_RESOLVED: 'consolidate_contradiction_resolved',
  CONTRADICTION_DISMISSED: 'consolidate_contradiction_dismissed',
  CONTRADICTION_NEEDS_MORE: 'consolidate_contradiction_needs_more',
});

/** Contradiction resolutions consolidate may land (same set as M15-10). */
export const CONSOLIDATE_RESOLUTIONS = Object.freeze([
  'superseded',
  'provisional',
  'retracted',
  'needs_more',
  'dismissed',
]);

const OWNER_DESK = 'owner:desk';
const META_REVISION = 'consolidate.revision';
const META_LAST_CHANGE_SET = 'consolidate.last_change_set_id';
const META_CHANGE_SET_PREFIX = 'consolidate.change_set.';
const MERGEABLE_STATES = Object.freeze(['active', 'provisional']);
const SUPERSEDABLE_STATES = Object.freeze(['active', 'provisional', 'expired']);
const SUCCESSOR_STATES = Object.freeze(['active', 'provisional']);
const EXPIRY_FIELDS = Object.freeze(['expiresAt', 'validTo']);
const SNAPSHOT_FIELDS = Object.freeze(['state', 'confidence', 'supersedes', 'supersededBy']);
const CONTRADICTION_SNAPSHOT_FIELDS = Object.freeze(['state', 'resolution']);
const KNOWN_CODES = new Set(['NOT_OWNER', 'NO_HER_WORDS', 'INVALID', 'BUDGET', 'STALE', 'UNAVAILABLE']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isGeneration(value) {
  return isNonEmptyString(value)
    || (typeof value === 'number' && Number.isFinite(value));
}

function sameGeneration(left, right) {
  if (left === undefined || left === null || right === undefined || right === null) return false;
  return typeof left === typeof right && left === right;
}

function isPromiseLike(value) {
  return (
    value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function'
  );
}

function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

function sha256Value(value) {
  return sha256Text(stableStringify(value));
}

function failure(code, detail) {
  return detail === undefined ? { ok: false, code } : { ok: false, code, detail };
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function recordSnapshot(record) {
  return {
    state: record.state ?? null,
    confidence: record.confidence ?? null,
    supersedes: record.supersedes ?? null,
    supersededBy: record.supersededBy ?? null,
  };
}

function contradictionSnapshot(contradiction) {
  return {
    state: contradiction.state ?? null,
    resolution: contradiction.resolution ?? null,
  };
}

function sameSnapshot(left, right, fields) {
  for (const field of fields) {
    if ((left?.[field] ?? null) !== (right?.[field] ?? null)) return false;
  }
  return true;
}

function deepClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// ---------------------------------------------------------------------------
// plan normalisation
// ---------------------------------------------------------------------------

function requireId(value, label) {
  if (!isNonEmptyString(value)) {
    throw new MemoryRuleError('INVALID', `${label} must be a non-blank string`);
  }
  return value;
}

function rawActionsOf(plan) {
  if (Array.isArray(plan.actions)) return plan.actions;
  if (Array.isArray(plan.operations)) return plan.operations;
  if (Array.isArray(plan.ops)) return plan.ops;
  return undefined;
}

/**
 * Turn the caller's action list into a canonical, id/enum-only form.
 * Structural validation happens here; state validation happens in the tx.
 */
function normalizeActions(rawActions) {
  if (!Array.isArray(rawActions) || rawActions.length === 0) {
    throw new MemoryRuleError('INVALID', 'plan.actions must be a non-empty array');
  }
  const out = [];
  rawActions.forEach((raw, index) => {
    if (!isPlainObject(raw)) {
      throw new MemoryRuleError('INVALID', `plan.actions[${index}] must be an object`);
    }
    switch (raw.type) {
      case 'merge':
      case 'dedupe': {
        const keepId = requireId(raw.keepId ?? raw.survivorId, `plan.actions[${index}].keepId`);
        let memberIds = raw.memberIds ?? raw.mergeIds;
        if (memberIds === undefined && Array.isArray(raw.recordIds)) {
          memberIds = raw.recordIds.filter((id) => id !== keepId);
        }
        if (!Array.isArray(memberIds) || memberIds.length === 0) {
          throw new MemoryRuleError(
            'INVALID',
            `plan.actions[${index}].memberIds must be a non-empty array of record ids`,
          );
        }
        const unique = [];
        for (const id of memberIds) {
          requireId(id, `plan.actions[${index}].memberIds[]`);
          if (!unique.includes(id)) unique.push(id);
        }
        if (unique.includes(keepId)) {
          throw new MemoryRuleError('INVALID', `plan.actions[${index}]: a record cannot be merged into itself`);
        }
        out.push({ type: 'merge', keepId, memberIds: unique });
        break;
      }
      case 'expire': {
        let ids;
        if (raw.recordId !== undefined) {
          ids = [raw.recordId];
        } else {
          ids = raw.recordIds;
        }
        if (!Array.isArray(ids) || ids.length === 0) {
          throw new MemoryRuleError(
            'INVALID',
            `plan.actions[${index}]: expire needs recordId or a non-empty recordIds array`,
          );
        }
        for (const id of ids) {
          requireId(id, `plan.actions[${index}].recordId`);
          out.push({ type: 'expire', recordId: id });
        }
        break;
      }
      case 'supersede': {
        out.push({
          type: 'supersede',
          recordId: requireId(raw.recordId, `plan.actions[${index}].recordId`),
          supersededBy: requireId(raw.supersededBy, `plan.actions[${index}].supersededBy`),
        });
        break;
      }
      case 'resolveContradiction': {
        if (
          raw.followUpQuestionId !== undefined
          || raw.followUp !== undefined
          || raw.whyNow !== undefined
        ) {
          throw new MemoryRuleError(
            'INVALID',
            `plan.actions[${index}]: consolidate only lands an existing contradiction; it cannot create or link a follow-up question`,
          );
        }
        const contradictionId = requireId(
          raw.contradictionId,
          `plan.actions[${index}].contradictionId`,
        );
        if (!CONSOLIDATE_RESOLUTIONS.includes(raw.resolution)) {
          throw new MemoryRuleError(
            'INVALID',
            `plan.actions[${index}].resolution must be one of ${CONSOLIDATE_RESOLUTIONS.join(', ')}`,
          );
        }
        const normalized = {
          type: 'resolveContradiction',
          contradictionId,
          resolution: raw.resolution,
        };
        if (raw.winnerRecordId !== undefined && raw.winnerRecordId !== null) {
          normalized.winnerRecordId = requireId(
            raw.winnerRecordId,
            `plan.actions[${index}].winnerRecordId`,
          );
        }
        if (raw.retractedRecordIds !== undefined && raw.retractedRecordIds !== null) {
          if (
            !Array.isArray(raw.retractedRecordIds)
            || raw.retractedRecordIds.length === 0
            || raw.retractedRecordIds.some((id) => !isNonEmptyString(id))
          ) {
            throw new MemoryRuleError(
              'INVALID',
              `plan.actions[${index}].retractedRecordIds must be a non-empty array of record ids`,
            );
          }
          normalized.retractedRecordIds = [...new Set(raw.retractedRecordIds)];
        }
        out.push(normalized);
        break;
      }
      default:
        throw new MemoryRuleError(
          'INVALID',
          `plan.actions[${index}].type must be merge | expire | supersede | resolveContradiction`,
        );
    }
  });
  return out;
}

/**
 * Design `consolidate({ ..., recordIds? })` field: an optional allow-list.
 * When given, every record the plan would change (plus the merge survivor that
 * only receives evidence links) must be inside the window. No implicit plan
 * generation happens here — actions stay explicit.
 */
function normalizeRecordIds(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.some((id) => !isNonEmptyString(id))) {
    throw new MemoryRuleError('INVALID', 'plan.recordIds must be an array of non-blank record ids');
  }
  return [...new Set(value)];
}

function assertWithinRecordIds(outcome, recordIds) {
  if (recordIds === null) return;
  const allowed = new Set(recordIds);
  for (const change of outcome.records) {
    if (!allowed.has(change.id)) {
      throw new MemoryRuleError('INVALID', `record ${change.id} is outside plan.recordIds`);
    }
  }
  for (const link of outcome.evidenceLinksAdded) {
    if (!allowed.has(link.recordId)) {
      throw new MemoryRuleError('INVALID', `record ${link.recordId} is outside plan.recordIds`);
    }
  }
  for (const group of outcome.groups) {
    for (const entry of group.records) {
      if (!allowed.has(entry.recordId)) {
        throw new MemoryRuleError('INVALID', `record ${entry.recordId} is outside plan.recordIds`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// service
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   repository?: object,
 *   store?: object,
 *   now?: unknown | (() => unknown),
 *   newId?: (prefix: string) => string,
 *   policyVersion?: string,
 *   ownerId?: string,
 *   sessionId?: string,
 *   channelId?: string,
 *   generation?: unknown | ((request: object) => unknown),
 *   authorize?: (request: object) => unknown,
 *   isEnabled?: () => boolean,
 * }} [options]
 */
export function createConsolidateService(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError('createConsolidateService requires an options object');
  }
  const repository = options.repository ?? options.store;
  const required = [
    'transaction',
    'executeOperation',
    'getRecord',
    'updateRecord',
    'listRecordEvidence',
    'linkRecordEvidence',
    'unlinkEvidence',
    'getTombstone',
    'findContradictions',
    'getContradiction',
    'updateContradiction',
    'insertAudit',
    'findAudits',
    'getMeta',
    'setMeta',
    'listMeta',
  ];
  if (
    !repository
    || typeof repository !== 'object'
    || required.some((name) => typeof repository[name] !== 'function')
  ) {
    throw new TypeError(`createConsolidateService: repository must expose ${required.join(', ')}`);
  }
  if (options.newId !== undefined && typeof options.newId !== 'function') {
    throw new TypeError('createConsolidateService: newId must be a function');
  }
  if (options.authorize !== undefined && typeof options.authorize !== 'function') {
    throw new TypeError('createConsolidateService: authorize must be a function');
  }
  if (options.isEnabled !== undefined && typeof options.isEnabled !== 'function') {
    throw new TypeError('createConsolidateService: isEnabled must be a function');
  }
  if (options.ownerId !== undefined && !isNonEmptyString(options.ownerId)) {
    throw new TypeError('createConsolidateService: ownerId must be a non-empty string');
  }
  if (options.sessionId !== undefined && !isNonEmptyString(options.sessionId)) {
    throw new TypeError('createConsolidateService: sessionId must be a non-empty string');
  }
  if (options.channelId !== undefined && options.channelId !== OWNER_DESK) {
    throw new TypeError('createConsolidateService: channelId must be owner:desk');
  }

  const idFactory = options.newId ?? ((prefix) => `${prefix}_${randomUUID()}`);
  const policyVersion = options.policyVersion === undefined ? POLICY_VERSION : options.policyVersion;
  if (!isNonEmptyString(policyVersion)) {
    throw new TypeError('createConsolidateService: policyVersion must be a non-empty string');
  }
  const pinnedOwner = options.ownerId ?? null;
  const pinnedSession = options.sessionId ?? null;

  function nextId(prefix) {
    const id = idFactory(prefix);
    if (!isNonEmptyString(id)) {
      throw new MemoryRuleError('INVALID', `newId(${JSON.stringify(prefix)}) returned an empty id`);
    }
    return id;
  }

  function resolveNow(explicit) {
    let value = explicit;
    if (value === undefined) {
      value = typeof options.now === 'function' ? options.now() : options.now;
    }
    if (value === undefined) value = new Date();
    return toIsoTime(value, 'now');
  }

  // -------------------------------------------------------------------------
  // authorization (re-checked on every entry; never cached)
  // -------------------------------------------------------------------------

  function authenticate(input, method) {
    const context = isPlainObject(input?.context) ? input.context : {};
    const ownerId = input?.ownerId ?? pinnedOwner;
    const sessionId = input?.sessionId ?? pinnedSession;
    const channelId = input?.channelId ?? context.channelId ?? options.channelId;
    let generation = input?.generation;
    if (generation === undefined && typeof options.generation !== 'function') {
      generation = options.generation;
    }
    if (!isNonEmptyString(ownerId)) return { ok: false, reason: 'ownerId is required' };
    if (!isNonEmptyString(sessionId)) return { ok: false, reason: 'sessionId is required' };
    if (channelId !== OWNER_DESK) return { ok: false, reason: 'owner:desk only' };
    if (!isGeneration(generation)) return { ok: false, reason: 'authorization generation is required' };
    if (pinnedOwner !== null && ownerId !== pinnedOwner) return { ok: false, reason: 'owner mismatch' };
    if (pinnedSession !== null && sessionId !== pinnedSession) {
      return { ok: false, reason: 'session mismatch' };
    }

    try {
      if (typeof options.isEnabled === 'function' && !options.isEnabled()) {
        return { ok: false, reason: 'provider is not enabled' };
      }
      if (typeof options.generation === 'function') {
        const current = options.generation({ ownerId, sessionId, channelId, generation, method });
        if (isPromiseLike(current)) return { ok: false, reason: 'generation reader must be synchronous' };
        if (!sameGeneration(generation, current)) {
          return { ok: false, reason: 'authorization generation changed' };
        }
      } else if (options.generation !== undefined) {
        if (!sameGeneration(generation, options.generation)) {
          return { ok: false, reason: 'authorization generation changed' };
        }
      }
      if (typeof options.authorize === 'function') {
        const verdict = options.authorize({ ownerId, sessionId, channelId, generation, method });
        if (isPromiseLike(verdict)) return { ok: false, reason: 'authorize must be synchronous' };
        const allowed = verdict === true
          || (verdict !== null && typeof verdict === 'object' && verdict.allowed === true);
        if (!allowed) return { ok: false, reason: 'authorize refused this binding' };
        if (
          verdict !== null
          && typeof verdict === 'object'
          && verdict.generation !== undefined
          && !sameGeneration(generation, verdict.generation)
        ) {
          return { ok: false, reason: 'authorization generation changed' };
        }
      }
    } catch (error) {
      return { ok: false, reason: `authorization failed: ${errorMessage(error)}` };
    }

    return { ok: true, ownerId, sessionId, channelId, generation };
  }

  function denied(auth) {
    return failure('NOT_OWNER', `consolidate is owner:desk only and needs a current authorization generation (${auth.reason})`);
  }

  // -------------------------------------------------------------------------
  // meta ledger helpers (aw_meta, no schema migration)
  // -------------------------------------------------------------------------

  function readRevision(tx) {
    const raw = tx.getMeta(META_REVISION);
    if (raw === null || raw === undefined) return '0';
    if (typeof raw !== 'string' || !/^(0|[1-9]\d*)$/.test(raw)) {
      throw new MemoryRuleError('UNAVAILABLE', 'consolidate revision in aw_meta is not an integer string');
    }
    return raw;
  }

  function bumpRevision(tx, current) {
    const next = String(Number(current) + 1);
    tx.setMeta(META_REVISION, next);
    return next;
  }

  function readChangeSetRaw(tx, id) {
    const raw = tx.getMeta(`${META_CHANGE_SET_PREFIX}${id}`);
    if (raw === null || raw === undefined) return null;
    try {
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      throw new MemoryRuleError('UNAVAILABLE', `consolidate change set ${JSON.stringify(id)} is not valid JSON`);
    }
  }

  function allChangeSets(tx) {
    const meta = tx.listMeta();
    const out = [];
    for (const [key, value] of Object.entries(meta)) {
      if (!key.startsWith(META_CHANGE_SET_PREFIX)) continue;
      if (typeof value !== 'string') continue;
      let parsed;
      try {
        parsed = JSON.parse(value);
      } catch {
        continue;
      }
      if (isPlainObject(parsed) && isNonEmptyString(parsed.id)) out.push(parsed);
    }
    out.sort((left, right) => Number(left.revision) - Number(right.revision));
    return out;
  }

  // -------------------------------------------------------------------------
  // in-transaction validation + mutation helpers
  // -------------------------------------------------------------------------

  function readRecord(tx, id) {
    const record = tx.getRecord(id);
    if (!record) throw new MemoryRuleError('INVALID', `record ${JSON.stringify(id)} does not exist`);
    return record;
  }

  /** Cleanup tombstones are untouchable: never revive or edit a forgotten row. */
  function assertNotTombstoned(tx, record) {
    if (record.state === 'forgotten') {
      throw new MemoryRuleError('STALE', `record ${record.id} is forgotten and cannot be consolidated`);
    }
    const tombstone = tx.getTombstone(record.id);
    if (tombstone) {
      throw new MemoryRuleError('STALE', `record ${record.id} has a cleanup tombstone and cannot be consolidated`);
    }
  }

  function assertNoOpenContradiction(tx, recordIds) {
    const open = tx.findContradictions({ state: 'open' });
    for (const contradiction of open) {
      const ids = Array.isArray(contradiction.recordIds) ? contradiction.recordIds : [];
      for (const id of recordIds) {
        if (ids.includes(id)) {
          throw new MemoryRuleError(
            'INVALID',
            `record ${id} is in an open contradiction (${contradiction.id}); resolve it instead of consolidating around it`,
          );
        }
      }
    }
  }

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

  /**
   * Current-evidence confidence/eligibility (same shared rule as
   * evidence-lifecycle retract and contradiction resolve). Returns null on any
   * policy/read failure so callers fail closed (never restore active).
   */
  function currentEvidenceEligibility(tx, record, now) {
    try {
      const rows = typeof tx.listEvidenceForRecord === 'function'
        ? tx.listEvidenceForRecord(record.id)
        : [];
      return evaluateRecordEligibility(record, Array.isArray(rows) ? rows : [], { now });
    } catch {
      return null;
    }
  }

  /**
   * A pre-dispute active state is a ceiling, not a grant: the current linked
   * evidence must still pass activeEligible. Otherwise clamp to provisional.
   * A provisional pre-state is never promoted here. This is the same B1 rule
   * as contradiction-service.restoredResolutionState.
   */
  function restoredResolutionState(tx, record, contradictionId, now) {
    const desired = stateBeforeDispute(tx, record.id, contradictionId);
    const evaluation = currentEvidenceEligibility(tx, record, now);
    const activeEligible = evaluation !== null && evaluation.activeEligible === true;
    return {
      desired,
      state: desired === 'active' && !activeEligible ? 'provisional' : desired,
      evaluation,
      activeEligible,
    };
  }

  function newJournal(tx, now, opKey) {
    return {
      tx,
      now,
      opKey,
      records: new Map(),
      contradictions: new Map(),
      linksAdded: [],
      merged: [],
      mergedGroups: [],
      expired: [],
      superseded: [],
      resolvedContradictionIds: [],
      groups: [],
      auditCount: 0,
    };
  }

  function auditAdd(j, entry) {
    j.tx.insertAudit({
      id: nextId('audit'),
      at: j.now,
      actor: 'provider',
      action: entry.action,
      objectType: entry.objectType,
      objectId: entry.objectId ?? null,
      beforeHash: entry.before === undefined || entry.before === null ? null : sha256Value(entry.before),
      afterHash: entry.after === undefined || entry.after === null ? null : sha256Value(entry.after),
      policyVersion,
      note: entry.note ?? null,
    });
    j.auditCount += 1;
  }

  /** Record a state patch with the journal's FIRST-before snapshot + audit. */
  function patchRecord(j, id, patch, action, note) {
    const before = readRecord(j.tx, id);
    if (!j.records.has(id)) j.records.set(id, recordSnapshot(before));
    const after = j.tx.updateRecord(id, { ...patch, updatedAt: j.now });
    auditAdd(j, { action, objectType: 'aw_record', objectId: id, before, after, note });
    return after;
  }

  function patchContradiction(j, id, patch, action, note) {
    const before = j.tx.getContradiction(id);
    if (!before) throw new MemoryRuleError('INVALID', `contradiction ${JSON.stringify(id)} does not exist`);
    if (!j.contradictions.has(id)) j.contradictions.set(id, contradictionSnapshot(before));
    const after = j.tx.updateContradiction(id, { ...patch, updatedAt: j.now });
    auditAdd(j, { action, objectType: 'aw_contradiction', objectId: id, before, after, note });
    return after;
  }

  // -------------------------------------------------------------------------
  // action: merge (dedupe)
  // -------------------------------------------------------------------------

  function applyMerge(j, action) {
    const keep = readRecord(j.tx, action.keepId);
    const members = action.memberIds.map((id) => readRecord(j.tx, id));
    const all = [keep, ...members];
    for (const record of all) {
      assertNotTombstoned(j.tx, record);
      if (!MERGEABLE_STATES.includes(record.state)) {
        throw new MemoryRuleError(
          'STALE',
          `record ${record.id} is ${String(record.state)}; only active/provisional records can be merged`,
        );
      }
      if (
        record.entry !== keep.entry
        || record.scope !== keep.scope
        || (record.sensitivity ?? 'none') !== (keep.sensitivity ?? 'none')
      ) {
        throw new MemoryRuleError(
          'INVALID',
          `merge group must share entry/scope/sensitivity (record ${record.id} differs from ${keep.id})`,
        );
      }
    }
    assertNoOpenContradiction(j.tx, all.map((record) => record.id));

    const evidenceByRecord = all.map((record) => ({
      recordId: record.id,
      herWordsDigest: sha256Value(record.herWords ?? null),
      evidenceIds: [...j.tx.listRecordEvidence(record.id)],
    }));
    const keepEvidence = new Set(evidenceByRecord[0].evidenceIds);
    const mergedEvidenceIds = [...evidenceByRecord[0].evidenceIds];

    for (const member of members) {
      patchRecord(
        j,
        member.id,
        { state: 'superseded', supersededBy: keep.id },
        CONSOLIDATE_AUDIT.RECORD_MERGED,
        `group=${keep.id};from=${member.state};to=superseded;supersededBy=${keep.id}`,
      );
      j.merged.push(member.id);
    }

    for (let index = 1; index < evidenceByRecord.length; index += 1) {
      for (const evidenceId of evidenceByRecord[index].evidenceIds) {
        if (keepEvidence.has(evidenceId)) continue;
        j.tx.linkRecordEvidence(keep.id, evidenceId);
        keepEvidence.add(evidenceId);
        mergedEvidenceIds.push(evidenceId);
        j.linksAdded.push({ recordId: keep.id, evidenceId });
        auditAdd(j, {
          action: CONSOLIDATE_AUDIT.RECORD_EVIDENCE_LINKED,
          objectType: 'aw_record_evidence',
          objectId: `${keep.id}:${evidenceId}`,
          before: null,
          after: { recordId: keep.id, evidenceId, group: keep.id },
          note: `recordId=${keep.id};evidenceId=${evidenceId};operation=merge`,
        });
      }
    }

    j.mergedGroups.push({ keepId: keep.id, memberIds: [...action.memberIds] });
    j.groups.push({
      keepId: keep.id,
      memberIds: [...action.memberIds],
      records: evidenceByRecord,
      mergedEvidenceIds,
    });
  }

  // -------------------------------------------------------------------------
  // action: expire
  // -------------------------------------------------------------------------

  function isDue(record, nowMs) {
    for (const field of EXPIRY_FIELDS) {
      const raw = record[field];
      if (raw === null || raw === undefined || raw === '') continue;
      let deadlineMs;
      try {
        deadlineMs = toEpochMs(raw, field);
      } catch {
        throw new MemoryRuleError('INVALID', `record ${record.id} has an unreadable ${field}`);
      }
      if (nowMs >= deadlineMs) return field;
    }
    return null;
  }

  function applyExpire(j, action) {
    const record = readRecord(j.tx, action.recordId);
    assertNotTombstoned(j.tx, record);
    if (!MERGEABLE_STATES.includes(record.state)) {
      throw new MemoryRuleError(
        'STALE',
        `record ${record.id} is ${String(record.state)}; only active/provisional records can expire`,
      );
    }
    assertNoOpenContradiction(j.tx, [record.id]);
    const dueField = isDue(record, toEpochMs(j.now, 'now'));
    if (dueField === null) {
      throw new MemoryRuleError(
        'INVALID',
        `record ${record.id} is not due (expiresAt/validTo are after ${j.now})`,
      );
    }
    patchRecord(
      j,
      record.id,
      { state: 'expired' },
      CONSOLIDATE_AUDIT.RECORD_EXPIRED,
      `deadline=${dueField};from=${record.state};to=expired`,
    );
    j.expired.push(record.id);
  }

  // -------------------------------------------------------------------------
  // action: supersede
  // -------------------------------------------------------------------------

  function applySupersede(j, action) {
    const oldId = action.recordId;
    const newId = action.supersededBy;
    if (oldId === newId) throw new MemoryRuleError('INVALID', 'a record cannot supersede itself');
    const oldRecord = readRecord(j.tx, oldId);
    const newRecord = readRecord(j.tx, newId);
    assertNotTombstoned(j.tx, oldRecord);
    assertNotTombstoned(j.tx, newRecord);
    if (oldRecord.state === 'superseded' && oldRecord.supersededBy === newId) {
      throw new MemoryRuleError('STALE', `record ${oldId} is already superseded by ${newId}`);
    }
    if (oldRecord.state === 'disputed' || newRecord.state === 'disputed') {
      throw new MemoryRuleError(
        'INVALID',
        'disputed records must leave disputed through contradiction resolution, not standalone supersede',
      );
    }
    assertNoOpenContradiction(j.tx, [oldId, newId]);
    if (!SUPERSEDABLE_STATES.includes(oldRecord.state)) {
      throw new MemoryRuleError('INVALID', `a ${String(oldRecord.state)} record cannot be superseded`);
    }
    if (!SUCCESSOR_STATES.includes(newRecord.state)) {
      throw new MemoryRuleError(
        'INVALID',
        `supersededBy record state ${String(newRecord.state)} cannot be a successor`,
      );
    }
    if (
      oldRecord.supersededBy !== null
      && oldRecord.supersededBy !== undefined
      && oldRecord.supersededBy !== newId
    ) {
      throw new MemoryRuleError('INVALID', 'record already has a different supersededBy');
    }
    if (
      newRecord.supersedes !== null
      && newRecord.supersedes !== undefined
      && newRecord.supersedes !== oldId
    ) {
      throw new MemoryRuleError('INVALID', 'supersededBy record already supersedes another record');
    }

    // Reject a cycle along either existing chain (same guard as M15-10).
    let cursor = newRecord;
    let supersedesCursor = oldRecord;
    for (let hops = 0; hops < 1000 && supersedesCursor; hops += 1) {
      if (hops > 0 && supersedesCursor.id === newRecord.id) {
        throw new MemoryRuleError('INVALID', 'supersede would create a cycle');
      }
      if (!isNonEmptyString(supersedesCursor.supersedes)) break;
      supersedesCursor = j.tx.getRecord(supersedesCursor.supersedes);
    }
    for (let hops = 0; hops < 1000 && cursor; hops += 1) {
      if (cursor.id === oldId && hops > 0) {
        throw new MemoryRuleError('INVALID', 'supersede would create a cycle');
      }
      if (!isNonEmptyString(cursor.supersededBy)) break;
      cursor = j.tx.getRecord(cursor.supersededBy);
    }

    patchRecord(
      j,
      oldId,
      { state: 'superseded', supersededBy: newId },
      CONSOLIDATE_AUDIT.RECORD_SUPERSEDED,
      `from=${oldRecord.state};to=superseded;supersededBy=${newId}`,
    );
    if (newRecord.supersedes !== oldId) {
      patchRecord(
        j,
        newId,
        { supersedes: oldId },
        CONSOLIDATE_AUDIT.RECORD_SUPERSEDES_LINKED,
        `supersedes=${oldId}`,
      );
    }
    j.superseded.push({ from: oldId, to: newId });
  }

  // -------------------------------------------------------------------------
  // action: resolve contradiction
  // -------------------------------------------------------------------------

  function resolveTargetIds(contradiction, action) {
    const recordIds = Array.isArray(contradiction.recordIds) ? [...contradiction.recordIds] : [];
    if (recordIds.length === 0) {
      throw new MemoryRuleError('INVALID', `contradiction ${contradiction.id} has no recordIds`);
    }
    if (action.resolution === 'superseded') {
      const winnerId = action.winnerRecordId ?? recordIds[0];
      if (!recordIds.includes(winnerId)) {
        throw new MemoryRuleError('INVALID', 'winnerRecordId must be a recordId of this contradiction');
      }
      if (recordIds.length < 2) {
        throw new MemoryRuleError('INVALID', 'superseded resolution needs at least one losing record');
      }
      return { recordIds, winnerId, retractedIds: [] };
    }
    if (action.resolution === 'retracted') {
      let retractedIds;
      if (Array.isArray(action.retractedRecordIds)) {
        if (action.retractedRecordIds.some((id) => !recordIds.includes(id))) {
          throw new MemoryRuleError(
            'INVALID',
            'retractedRecordIds must be a subset of this contradiction\u2019s recordIds',
          );
        }
        retractedIds = [...new Set(action.retractedRecordIds)];
      } else {
        const defaultWinner = action.winnerRecordId ?? recordIds[0];
        if (!recordIds.includes(defaultWinner)) {
          throw new MemoryRuleError('INVALID', 'winnerRecordId must be a recordId of this contradiction');
        }
        retractedIds = recordIds.filter((id) => id !== defaultWinner);
      }
      if (retractedIds.length === 0) {
        throw new MemoryRuleError('INVALID', 'retracted resolution needs at least one retracted record');
      }
      return { recordIds, winnerId: null, retractedIds };
    }
    return { recordIds, winnerId: null, retractedIds: [] };
  }

  function applyResolveContradiction(j, action) {
    const contradiction = j.tx.getContradiction(action.contradictionId);
    if (!contradiction) {
      throw new MemoryRuleError('INVALID', `contradiction ${JSON.stringify(action.contradictionId)} does not exist`);
    }
    const resolution = action.resolution;
    if (!CONSOLIDATE_RESOLUTIONS.includes(resolution)) {
      throw new MemoryRuleError('INVALID', `resolution must be one of ${CONSOLIDATE_RESOLUTIONS.join(', ')}`);
    }
    if (contradiction.state !== 'open') {
      throw new MemoryRuleError(
        'STALE',
        `contradiction ${contradiction.id} is already ${String(contradiction.state)}${contradiction.resolution ? ` (${contradiction.resolution})` : ''}`,
      );
    }
    if (resolution === 'needs_more' && contradiction.resolution === 'needs_more') {
      throw new MemoryRuleError('STALE', `contradiction ${contradiction.id} is already needs_more`);
    }

    const recordIds = Array.isArray(contradiction.recordIds) ? [...contradiction.recordIds] : [];
    if (recordIds.length === 0) {
      throw new MemoryRuleError('INVALID', `contradiction ${contradiction.id} has no recordIds`);
    }
    const records = recordIds.map((id) => readRecord(j.tx, id));
    for (const record of records) assertNotTombstoned(j.tx, record);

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

    const targets = resolveTargetIds(contradiction, action);

    if (resolution === 'needs_more') {
      patchContradiction(
        j,
        contradiction.id,
        { resolution: 'needs_more' },
        CONSOLIDATE_AUDIT.CONTRADICTION_NEEDS_MORE,
        'state=open;resolution=needs_more',
      );
      j.resolvedContradictionIds.push(contradiction.id);
      return;
    }

    if (resolution === 'dismissed') {
      for (const record of records) {
        const restored = restoredResolutionState(j.tx, record, contradiction.id, j.now);
        const patch = { state: restored.state };
        if (restored.evaluation !== null) patch.confidence = restored.evaluation.confidence;
        patchRecord(
          j,
          record.id,
          patch,
          CONSOLIDATE_AUDIT.RECORD_RESTORED,
          `from=disputed;to=${restored.state};contradictionId=${contradiction.id};operation=dismissed`
            + `;prior=${restored.desired};eligible=${restored.activeEligible}`
            + `;confidence=${record.confidence}->${patch.confidence ?? record.confidence}`,
        );
      }
      patchContradiction(
        j,
        contradiction.id,
        { state: 'dismissed', resolution: null },
        CONSOLIDATE_AUDIT.CONTRADICTION_DISMISSED,
        'state=dismissed;resolution=null',
      );
      j.resolvedContradictionIds.push(contradiction.id);
      return;
    }

    if (resolution === 'provisional') {
      for (const record of records) {
        const evaluation = currentEvidenceEligibility(j.tx, record, j.now);
        const patch = { state: 'provisional' };
        if (evaluation !== null) patch.confidence = evaluation.confidence;
        patchRecord(
          j,
          record.id,
          patch,
          CONSOLIDATE_AUDIT.RECORD_STATE_CHANGED,
          `from=disputed;to=provisional;contradictionId=${contradiction.id}`
            + `;confidence=${record.confidence}->${patch.confidence ?? record.confidence}`
            + `;eligible=${evaluation !== null && evaluation.activeEligible === true}`,
        );
      }
      patchContradiction(
        j,
        contradiction.id,
        { state: 'resolved', resolution: 'provisional' },
        CONSOLIDATE_AUDIT.CONTRADICTION_RESOLVED,
        'state=resolved;resolution=provisional',
      );
      j.resolvedContradictionIds.push(contradiction.id);
      return;
    }

    if (resolution === 'superseded') {
      const winnerId = targets.winnerId;
      const winner = records.find((record) => record.id === winnerId);
      const losers = records.filter((record) => record.id !== winnerId);
      for (const loser of losers) {
        if (loser.supersededBy !== null && loser.supersededBy !== winnerId) {
          throw new MemoryRuleError('INVALID', `record ${loser.id} already has a different supersededBy`);
        }
      }
      let supersedesValue = winner.supersedes ?? null;
      if (supersedesValue === null) supersedesValue = losers[0].id;
      if (!losers.some((loser) => loser.id === supersedesValue)) {
        supersedesValue = winner.supersedes ?? null; // keep an existing unrelated chain link
      }
      const restoredWinner = restoredResolutionState(j.tx, winner, contradiction.id, j.now);
      const previousWinnerState = restoredWinner.state;
      for (const loser of losers) {
        patchRecord(
          j,
          loser.id,
          { state: 'superseded', supersededBy: winnerId },
          CONSOLIDATE_AUDIT.RECORD_SUPERSEDED,
          `from=disputed;to=superseded;supersededBy=${winnerId};contradictionId=${contradiction.id}`,
        );
        j.superseded.push({ from: loser.id, to: winnerId });
      }
      const winnerPatch = { state: previousWinnerState };
      if (restoredWinner.evaluation !== null) {
        winnerPatch.confidence = restoredWinner.evaluation.confidence;
      }
      if (supersedesValue !== null && supersedesValue !== winner.supersedes) {
        winnerPatch.supersedes = supersedesValue;
      }
      const winnerAfter = patchRecord(
        j,
        winner.id,
        winnerPatch,
        CONSOLIDATE_AUDIT.RECORD_RESTORED,
        `from=disputed;to=${previousWinnerState};contradictionId=${contradiction.id};supersedes=${supersedesValue ?? ''}`
          + `;prior=${restoredWinner.desired};eligible=${restoredWinner.activeEligible}`
          + `;confidence=${winner.confidence}->${winnerPatch.confidence ?? winner.confidence}`,
      );
      if (winnerPatch.supersedes !== undefined) {
        auditAdd(j, {
          action: CONSOLIDATE_AUDIT.RECORD_SUPERSEDES_LINKED,
          objectType: 'aw_record',
          objectId: winner.id,
          before: winner,
          after: winnerAfter,
          note: `supersedes=${winnerPatch.supersedes};contradictionId=${contradiction.id}`,
        });
      }
      patchContradiction(
        j,
        contradiction.id,
        { state: 'resolved', resolution: 'superseded' },
        CONSOLIDATE_AUDIT.CONTRADICTION_RESOLVED,
        `state=resolved;resolution=superseded;winner=${winnerId}`,
      );
      j.resolvedContradictionIds.push(contradiction.id);
      return;
    }

    if (resolution === 'retracted') {
      for (const record of records) {
        if (targets.retractedIds.includes(record.id)) {
          patchRecord(
            j,
            record.id,
            { state: 'retracted' },
            CONSOLIDATE_AUDIT.RECORD_RETRACTED,
            `from=disputed;to=retracted;contradictionId=${contradiction.id}`,
          );
        } else {
          const restored = restoredResolutionState(j.tx, record, contradiction.id, j.now);
          const patch = { state: restored.state };
          if (restored.evaluation !== null) patch.confidence = restored.evaluation.confidence;
          patchRecord(
            j,
            record.id,
            patch,
            CONSOLIDATE_AUDIT.RECORD_RESTORED,
            `from=disputed;to=${restored.state};contradictionId=${contradiction.id}`
              + `;prior=${restored.desired};eligible=${restored.activeEligible}`
              + `;confidence=${record.confidence}->${patch.confidence ?? record.confidence}`,
          );
        }
      }
      patchContradiction(
        j,
        contradiction.id,
        { state: 'resolved', resolution: 'retracted' },
        CONSOLIDATE_AUDIT.CONTRADICTION_RESOLVED,
        `state=resolved;resolution=retracted;retracted=${targets.retractedIds.join(',')}`,
      );
      j.resolvedContradictionIds.push(contradiction.id);
    }
  }

  // -------------------------------------------------------------------------
  // plan execution (mutates inside the caller's transaction; caller decides
  // whether that transaction commits or is rolled back for dry-run)
  // -------------------------------------------------------------------------

  function executePlan(tx, actions, now, opKey) {
    const j = newJournal(tx, now, opKey);
    for (const action of actions) {
      if (action.type === 'merge') applyMerge(j, action);
      else if (action.type === 'expire') applyExpire(j, action);
      else if (action.type === 'supersede') applySupersede(j, action);
      else if (action.type === 'resolveContradiction') applyResolveContradiction(j, action);
      else throw new MemoryRuleError('INVALID', `unknown consolidate action type ${JSON.stringify(action.type)}`);
    }

    const recordChanges = [];
    for (const [id, before] of j.records) {
      const record = tx.getRecord(id);
      if (!record) throw new MemoryRuleError('UNAVAILABLE', `record ${id} disappeared during consolidate`);
      recordChanges.push({ id, before, after: recordSnapshot(record) });
    }
    const contradictionChanges = [];
    for (const [id, before] of j.contradictions) {
      const contradiction = tx.getContradiction(id);
      if (!contradiction) {
        throw new MemoryRuleError('UNAVAILABLE', `contradiction ${id} disappeared during consolidate`);
      }
      contradictionChanges.push({ id, before, after: contradictionSnapshot(contradiction) });
    }

    const planHash = sha256Value(actions);
    const counts = {
      mergedGroups: j.mergedGroups.length,
      mergedRecords: j.merged.length,
      evidenceLinksAdded: j.linksAdded.length,
      expired: j.expired.length,
      superseded: j.superseded.length,
      contradictionsResolved: j.resolvedContradictionIds.length,
      recordsChanged: recordChanges.length,
      contradictionsChanged: contradictionChanges.length,
      audits: j.auditCount,
    };

    return {
      planHash,
      actions,
      records: recordChanges,
      contradictions: contradictionChanges,
      evidenceLinksAdded: j.linksAdded.map((entry) => ({ ...entry })),
      groups: j.groups,
      merged: [...j.merged],
      mergedGroups: j.mergedGroups.map((group) => ({ ...group, memberIds: [...group.memberIds] })),
      expired: [...j.expired],
      superseded: j.superseded.map((entry) => ({ ...entry })),
      contradictionsResolved: [...j.resolvedContradictionIds],
      counts,
    };
  }

  function planWithStaleCheck(tx, input, revisionField) {
    const current = readRevision(tx);
    const raw = input?.[revisionField];
    if (raw === undefined || raw === null) return current;
    if (String(raw) !== current) {
      throw new MemoryRuleError(
        'STALE',
        `plan ${revisionField}=${String(raw)} does not match current consolidate revision ${current}; re-run dryRun`,
      );
    }
    return current;
  }

  // -------------------------------------------------------------------------
  // dryRun
  // -------------------------------------------------------------------------

  class DryRunAbort extends Error {
    constructor(preview) {
      super('consolidate dry-run preview');
      this.name = 'DryRunAbort';
      this.preview = preview;
    }
  }

  function dryRun(input) {
    if (!isPlainObject(input)) return failure('INVALID', 'dryRun expects a plan object');
    const auth = authenticate(input, 'consolidate_dry_run');
    if (!auth.ok) return denied(auth);
    try {
      const actions = normalizeActions(rawActionsOf(input));
      const recordIds = normalizeRecordIds(input.recordIds);
      const now = resolveNow(input.now);
      let preview = null;
      let revision = null;
      try {
        repository.transaction((tx) => {
          revision = planWithStaleCheck(tx, input, 'baseRevision');
          preview = executePlan(tx, actions, now, input.opKey ?? null);
          assertWithinRecordIds(preview, recordIds);
          throw new DryRunAbort(preview);
        });
      } catch (error) {
        if (!(error instanceof DryRunAbort)) throw error;
        preview = error.preview;
      }
      return {
        ok: true,
        dryRun: true,
        revision,
        now,
        planHash: preview.planHash,
        recordIds,
        actions: preview.actions,
        records: preview.records,
        contradictionChanges: preview.contradictions,
        evidenceLinksAdded: preview.evidenceLinksAdded,
        groups: preview.groups,
        merged: preview.merged,
        mergedGroups: preview.mergedGroups,
        expired: preview.expired,
        superseded: preview.superseded,
        contradictions: preview.contradictionsResolved,
        contradictionsResolved: preview.contradictionsResolved,
        counts: preview.counts,
      };
    } catch (error) {
      return toFailure(error);
    }
  }

  // -------------------------------------------------------------------------
  // apply
  // -------------------------------------------------------------------------

  function buildApplyPayload(input, auth, actions) {
    return {
      ownerId: auth.ownerId,
      sessionId: auth.sessionId,
      channelId: auth.channelId,
      generation: auth.generation,
      baseRevision: input.baseRevision === undefined ? null : String(input.baseRevision),
      recordIds: normalizeRecordIds(input.recordIds),
      now: input.now === undefined ? null : resolveNow(input.now),
      actions,
    };
  }

  function safeApplyReceipt(outcome) {
    return {
      ok: true,
      changeSetId: outcome.changeSetId,
      revision: outcome.revision,
      baseRevision: outcome.baseRevision,
      planHash: outcome.planHash,
      merged: outcome.merged,
      mergedGroups: outcome.mergedGroups,
      expired: outcome.expired,
      superseded: outcome.superseded,
      contradictions: outcome.contradictions,
      counts: outcome.counts,
    };
  }

  function apply(input) {
    if (!isPlainObject(input)) return failure('INVALID', 'apply expects a plan object');
    if (!isNonEmptyString(input.opKey)) return failure('INVALID', 'apply requires a non-empty opKey');
    const auth = authenticate(input, 'consolidate_apply');
    if (!auth.ok) return denied(auth);
    try {
      const actions = normalizeActions(rawActionsOf(input));
      const recordIds = normalizeRecordIds(input.recordIds);
      if (input.baseRevision === undefined || input.baseRevision === null) {
        throw new MemoryRuleError('INVALID', 'apply requires baseRevision from dryRun(plan).revision');
      }
      const now = resolveNow(input.now);
      const payload = buildApplyPayload(input, auth, actions);
      const outcome = repository.executeOperation(
        {
          opKey: input.opKey,
          method: CONSOLIDATE_METHOD.APPLY,
          payload,
          summarizeResult: (result) => result,
        },
        (tx) => {
          const previousRevision = planWithStaleCheck(tx, input, 'baseRevision');
          // Re-check the exact revision string too (planWithStaleCheck already
          // requires it to match) so the ledger records a clean base.
          const applied = executePlan(tx, actions, now, input.opKey);
          assertWithinRecordIds(applied, recordIds);
          const changeSetId = nextId('consolidate');
          const revision = bumpRevision(tx, previousRevision);
          const changeSet = {
            id: changeSetId,
            opKey: input.opKey,
            ownerId: auth.ownerId,
            sessionId: auth.sessionId,
            channelId: auth.channelId,
            generation: auth.generation,
            planHash: applied.planHash,
            createdAt: now,
            now,
            baseRevision: previousRevision,
            revision,
            status: 'applied',
            actions: applied.actions,
            records: applied.records,
            contradictions: applied.contradictions,
            evidenceLinksAdded: applied.evidenceLinksAdded,
            groups: applied.groups,
            merged: applied.merged,
            mergedGroups: applied.mergedGroups,
            expired: applied.expired,
            superseded: applied.superseded,
            contradictionsResolved: applied.contradictionsResolved,
            counts: applied.counts,
            rolledBackAt: null,
            rollbackOpKey: null,
            rollbackRevision: null,
          };
          tx.setMeta(`${META_CHANGE_SET_PREFIX}${changeSetId}`, JSON.stringify(changeSet));
          tx.setMeta(META_LAST_CHANGE_SET, changeSetId);
          auditAdd(
            { tx, now, auditCount: 0 },
            {
              action: CONSOLIDATE_AUDIT.CHANGE_SET_APPLIED,
              objectType: 'aw_consolidate_change_set',
              objectId: changeSetId,
              before: { revision: previousRevision },
              after: { revision, changeSetId, planHash: applied.planHash },
              note: `revision=${revision};records=${applied.counts.recordsChanged};expired=${applied.expired.length};superseded=${applied.superseded.length};contradictions=${applied.contradictionsResolved.length}`,
            },
          );
          const receipt = {
            ok: true,
            changeSetId,
            revision,
            baseRevision: previousRevision,
            planHash: applied.planHash,
            merged: applied.merged,
            mergedGroups: applied.mergedGroups,
            expired: applied.expired,
            superseded: applied.superseded,
            contradictions: applied.contradictionsResolved,
            counts: applied.counts,
          };
          return safeApplyReceipt(receipt);
        },
      );
      if (isPromiseLike(outcome)) {
        return failure('UNAVAILABLE', 'repository.executeOperation must be synchronous');
      }
      if (!isPlainObject(outcome) || !isPlainObject(outcome.result)) {
        return failure('UNAVAILABLE', 'repository.executeOperation must return {replayed, result}');
      }
      const changeSet = readChangeSetById(outcome.result.changeSetId);
      // BH-M2-03: an apply receipt is only a valid replay while its change
      // set is still applied. After a rollback the old opKey must not look
      // like a successful applied change to automated retry callers.
      if (outcome.replayed === true && (!changeSet || changeSet.status !== 'applied')) {
        return {
          ...failure(
            'STALE',
            `replayed apply receipt refers to a change set that is ${changeSet ? String(changeSet.status) : 'missing'}, not applied`,
          ),
          replayed: true,
          changeSetId: outcome.result.changeSetId,
          ...(changeSet ? { changeSet } : {}),
        };
      }
      return {
        ...outcome.result,
        replayed: outcome.replayed === true,
        ...(changeSet ? { changeSet } : {}),
      };
    } catch (error) {
      return toFailure(error);
    }
  }

  // -------------------------------------------------------------------------
  // read helpers
  // -------------------------------------------------------------------------

  function readChangeSetById(changeSetId) {
    if (!isNonEmptyString(changeSetId)) return null;
    let raw;
    try {
      raw = repository.getMeta(`${META_CHANGE_SET_PREFIX}${changeSetId}`);
    } catch {
      return null;
    }
    if (raw === null || raw === undefined) return null;
    try {
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function getChangeSet(changeSetId) {
    return readChangeSetById(changeSetId);
  }

  function listChangeSets() {
    return allChangeSets(repository);
  }

  function getRevision() {
    return readRevision(repository);
  }

  function verifyChangeSet(changeSetId) {
    const changeSet = readChangeSetById(changeSetId);
    if (!changeSet) return failure('INVALID', `change set ${JSON.stringify(changeSetId)} does not exist`);
    const rolledBack = changeSet.status === 'rolled_back';
    const mismatches = [];
    for (const entry of changeSet.records ?? []) {
      const record = repository.getRecord(entry.id);
      const expected = rolledBack ? entry.before : entry.after;
      if (!record) {
        mismatches.push({ kind: 'record_missing', id: entry.id });
        continue;
      }
      const actual = recordSnapshot(record);
      if (!sameSnapshot(actual, expected, SNAPSHOT_FIELDS)) {
        mismatches.push({ kind: 'record_state', id: entry.id, expected, actual });
      }
    }
    for (const entry of changeSet.contradictions ?? []) {
      const contradiction = repository.getContradiction(entry.id);
      const expected = rolledBack ? entry.before : entry.after;
      if (!contradiction) {
        mismatches.push({ kind: 'contradiction_missing', id: entry.id });
        continue;
      }
      const actual = contradictionSnapshot(contradiction);
      if (!sameSnapshot(actual, expected, CONTRADICTION_SNAPSHOT_FIELDS)) {
        mismatches.push({ kind: 'contradiction_state', id: entry.id, expected, actual });
      }
    }
    for (const link of changeSet.evidenceLinksAdded ?? []) {
      const links = repository.listRecordEvidence(link.recordId);
      const present = links.includes(link.evidenceId);
      if (present === rolledBack) {
        mismatches.push({ kind: 'evidence_link', id: `${link.recordId}:${link.evidenceId}` });
      }
    }
    return {
      ok: true,
      changeSetId,
      status: changeSet.status,
      verified: mismatches.length === 0,
      mismatches,
    };
  }

  // -------------------------------------------------------------------------
  // rollback
  // -------------------------------------------------------------------------

  function safeRollbackReceipt(outcome) {
    return {
      ok: true,
      changeSetId: outcome.changeSetId,
      revision: outcome.revision,
      previousRevision: outcome.previousRevision,
      replayed: false,
      alreadyRolledBack: outcome.alreadyRolledBack === true,
      restored: outcome.restored,
    };
  }

  function rollback(changeSetIdOrRequest, maybeOptions) {
    let input;
    if (typeof changeSetIdOrRequest === 'string') {
      input = { ...(isPlainObject(maybeOptions) ? maybeOptions : {}), changeSetId: changeSetIdOrRequest };
    } else if (isPlainObject(changeSetIdOrRequest)) {
      input = { ...changeSetIdOrRequest };
    } else {
      return failure('INVALID', 'rollback expects a changeSetId string or a request object');
    }
    if (!isNonEmptyString(input.changeSetId)) {
      return failure('INVALID', 'rollback requires changeSetId');
    }

    const auth = authenticate(input, 'consolidate_rollback');
    if (!auth.ok) return denied(auth);

    const opKey = isNonEmptyString(input.opKey)
      ? input.opKey
      : nextId(`${CONSOLIDATE_METHOD.ROLLBACK}:auto`);
    try {
      const now = resolveNow(input.now);
      const payload = {
        ownerId: auth.ownerId,
        sessionId: auth.sessionId,
        channelId: auth.channelId,
        generation: auth.generation,
        changeSetId: input.changeSetId,
        revision: input.revision === undefined ? null : String(input.revision),
        now: input.now === undefined ? null : now,
      };
      const outcome = repository.executeOperation(
        {
          opKey,
          method: CONSOLIDATE_METHOD.ROLLBACK,
          payload,
          summarizeResult: (result) => result,
        },
        (tx) => rollbackInTransaction(tx, input, auth, opKey, now),
      );
      if (isPromiseLike(outcome)) {
        return failure('UNAVAILABLE', 'repository.executeOperation must be synchronous');
      }
      if (!isPlainObject(outcome) || !isPlainObject(outcome.result)) {
        return failure('UNAVAILABLE', 'repository.executeOperation must return {replayed, result}');
      }
      const changeSet = readChangeSetById(outcome.result.changeSetId);
      return {
        ...outcome.result,
        replayed: outcome.replayed === true,
        ...(changeSet ? { changeSet } : {}),
      };
    } catch (error) {
      return toFailure(error);
    }
  }

  function rollbackInTransaction(tx, input, auth, opKey, now) {
    const changeSet = readChangeSetRaw(tx, input.changeSetId);
    if (!changeSet) {
      throw new MemoryRuleError('INVALID', `change set ${JSON.stringify(input.changeSetId)} does not exist`);
    }
    if (changeSet.ownerId !== auth.ownerId || changeSet.sessionId !== auth.sessionId) {
      throw new MemoryRuleError('NOT_OWNER', 'rollback owner/session does not match the recorded change set');
    }
    if (!sameGeneration(changeSet.generation, auth.generation)) {
      throw new MemoryRuleError(
        'NOT_OWNER',
        'rollback must use the same authorization generation as the original apply',
      );
    }
    const currentRevision = readRevision(tx);

    if (changeSet.status === 'rolled_back') {
      const receipt = {
        ok: true,
        changeSetId: changeSet.id,
        revision: currentRevision,
        previousRevision: currentRevision,
        replayed: false,
        alreadyRolledBack: true,
        restored: { records: 0, contradictions: 0, evidenceLinks: 0 },
      };
      return safeRollbackReceipt(receipt);
    }
    if (changeSet.status !== 'applied') {
      throw new MemoryRuleError('UNAVAILABLE', `change set ${changeSet.id} has an unknown status`);
    }

    if (input.revision !== undefined && input.revision !== null) {
      if (String(input.revision) !== currentRevision) {
        throw new MemoryRuleError(
          'STALE',
          `rollback revision=${String(input.revision)} does not match current consolidate revision ${currentRevision}`,
        );
      }
    }

    const top = allChangeSets(tx).filter((entry) => entry.status === 'applied').pop() ?? null;
    if (!top || top.id !== changeSet.id) {
      throw new MemoryRuleError(
        'STALE',
        `only the latest applied change set can be rolled back (latest is ${top ? top.id : 'none'})`,
      );
    }

    // Verify every recorded "after" state still holds before changing anything.
    const mismatches = [];
    for (const entry of changeSet.records ?? []) {
      const record = tx.getRecord(entry.id);
      if (!record) {
        mismatches.push(`record ${entry.id} is missing`);
        continue;
      }
      if (tx.getTombstone(entry.id)) {
        throw new MemoryRuleError(
          'STALE',
          `record ${entry.id} was forgotten by cleanup after this change set; rollback will not revive it`,
        );
      }
      const actual = recordSnapshot(record);
      if (!sameSnapshot(actual, entry.after, SNAPSHOT_FIELDS)) {
        mismatches.push(`record ${entry.id} state changed since apply`);
      }
    }
    for (const entry of changeSet.contradictions ?? []) {
      const contradiction = tx.getContradiction(entry.id);
      if (!contradiction) {
        mismatches.push(`contradiction ${entry.id} is missing`);
        continue;
      }
      if (!sameSnapshot(contradictionSnapshot(contradiction), entry.after, CONTRADICTION_SNAPSHOT_FIELDS)) {
        mismatches.push(`contradiction ${entry.id} state changed since apply`);
      }
    }
    for (const link of changeSet.evidenceLinksAdded ?? []) {
      const links = tx.listRecordEvidence(link.recordId);
      if (!links.includes(link.evidenceId)) {
        mismatches.push(`evidence link ${link.recordId}:${link.evidenceId} was removed since apply`);
      }
    }
    if (mismatches.length > 0) {
      throw new MemoryRuleError(
        'STALE',
        `change set ${changeSet.id} cannot be rolled back cleanly: ${mismatches.join('; ')}`,
      );
    }

    // Restore record snapshots (state / supersedes / supersededBy only — never
    // confidence, herWords, evidence text, touch fields or anything else).
    let restoredRecords = 0;
    for (const entry of changeSet.records ?? []) {
      const before = tx.getRecord(entry.id);
      const patch = {};
      for (const field of SNAPSHOT_FIELDS) patch[field] = entry.before[field] ?? null;
      const after = tx.updateRecord(entry.id, { ...patch, updatedAt: now });
      auditAdd(
        { tx, now, auditCount: 0 },
        {
          action: CONSOLIDATE_AUDIT.RECORD_RESTORED,
          objectType: 'aw_record',
          objectId: entry.id,
          before,
          after,
          note: `changeSet=${changeSet.id};from=${before.state};to=${after.state};rollback=true`,
        },
      );
      restoredRecords += 1;
    }

    let restoredLinks = 0;
    for (const link of changeSet.evidenceLinksAdded ?? []) {
      const removed = tx.unlinkEvidence(link.recordId, link.evidenceId);
      if (removed) {
        auditAdd(
          { tx, now, auditCount: 0 },
          {
            action: CONSOLIDATE_AUDIT.RECORD_EVIDENCE_UNLINKED,
            objectType: 'aw_record_evidence',
            objectId: `${link.recordId}:${link.evidenceId}`,
            before: { recordId: link.recordId, evidenceId: link.evidenceId },
            after: null,
            note: `recordId=${link.recordId};evidenceId=${link.evidenceId};changeSet=${changeSet.id}`,
          },
        );
        restoredLinks += 1;
      }
    }

    let restoredContradictions = 0;
    for (const entry of changeSet.contradictions ?? []) {
      const before = tx.getContradiction(entry.id);
      const patch = {
        state: entry.before.state,
        resolution: entry.before.resolution ?? null,
      };
      const after = tx.updateContradiction(entry.id, { ...patch, updatedAt: now });
      auditAdd(
        { tx, now, auditCount: 0 },
        {
          action: CONSOLIDATE_AUDIT.RECORD_RESTORED,
          objectType: 'aw_contradiction',
          objectId: entry.id,
          before,
          after,
          note: `changeSet=${changeSet.id};state=${after.state};resolution=${after.resolution ?? ''};rollback=true`,
        },
      );
      restoredContradictions += 1;
    }

    const revision = bumpRevision(tx, currentRevision);
    const rolledBack = {
      ...changeSet,
      status: 'rolled_back',
      rolledBackAt: now,
      rollbackOpKey: opKey,
      rollbackRevision: revision,
    };
    tx.setMeta(`${META_CHANGE_SET_PREFIX}${changeSet.id}`, JSON.stringify(rolledBack));
    tx.setMeta(META_LAST_CHANGE_SET, changeSet.id);
    auditAdd(
      { tx, now, auditCount: 0 },
      {
        action: CONSOLIDATE_AUDIT.CHANGE_SET_ROLLED_BACK,
        objectType: 'aw_consolidate_change_set',
        objectId: changeSet.id,
        before: { revision: currentRevision, status: 'applied' },
        after: { revision, changeSetId: changeSet.id, status: 'rolled_back' },
        note: `revision=${revision};records=${restoredRecords};links=${restoredLinks};contradictions=${restoredContradictions}`,
      },
    );

    const receipt = {
      ok: true,
      changeSetId: changeSet.id,
      revision,
      previousRevision: currentRevision,
      replayed: false,
      alreadyRolledBack: false,
      restored: {
        records: restoredRecords,
        evidenceLinks: restoredLinks,
        contradictions: restoredContradictions,
      },
    };
    return safeRollbackReceipt(receipt);
  }

  // -------------------------------------------------------------------------
  // error mapping: the six design codes only
  // -------------------------------------------------------------------------

  function toFailure(error) {
    const code = typeof error?.code === 'string' && KNOWN_CODES.has(error.code)
      ? error.code
      : 'UNAVAILABLE';
    return failure(code, errorMessage(error));
  }

  return Object.freeze({
    dryRun,
    apply,
    rollback,
    getChangeSet,
    listChangeSets,
    getRevision,
    verifyChangeSet,
    method: CONSOLIDATE_METHOD,
    auditActions: CONSOLIDATE_AUDIT,
    resolutions: CONSOLIDATE_RESOLUTIONS,
    policyVersion,
  });
}
