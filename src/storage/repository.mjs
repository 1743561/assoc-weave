// M1-02: SQLite repository boundary, transactions and opKey idempotency.
//
// This module is persistence only. It owns row access and transaction
// atomicity; gates, confidence, state-transition rules and audit wording
// belong to the service layer. All row objects use the camelCase names from
// the design; SQLite columns stay snake_case. JSON columns are serialized on
// write and parsed on read. Time columns are TEXT and are stored as ISO-8601
// strings (callers supply them; only am_idempotency.created_at uses the
// injected/ambient clock).
import { createHash, randomUUID } from 'node:crypto';
import { MemoryRuleError } from '../core/errors.mjs';
import { stableStringify } from '../core/idempotency.mjs';
import { toIsoTime } from '../core/time.mjs';
import { applyMigrations, closeDb, openDb } from './sqlite.mjs';

function invalid(detail) {
  return new MemoryRuleError('INVALID', detail);
}

function isPromiseLike(value) {
  return (
    value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function'
  );
}

/**
 * Generate a fresh opaque id. Callers do this before writing; ids are never
 * derived from inquiryId or content.
 * @param {string} [prefix]
 * @returns {string}
 */
export function newId(prefix = 'id') {
  if (typeof prefix !== 'string' || prefix.trim().length === 0) {
    throw invalid('newId: prefix must be a non-empty string');
  }
  return `${prefix}_${randomUUID()}`;
}

/**
 * Build the scoped opKey the design requires:
 * ownerId + sessionId + method + operationId (the per-attempt id).
 * operationId is NOT an inquiryId. The result is a deterministic,
 * unambiguous string; JSON array encoding keeps separators out of the parts.
 *
 * @param {{ ownerId: string, sessionId: string, method: string, operationId: string }} scope
 * @returns {string}
 */
export function buildOpKey(scope) {
  if (scope === null || typeof scope !== 'object' || Array.isArray(scope)) {
    throw invalid('buildOpKey: scope must be an object');
  }
  const { ownerId, sessionId, method, operationId } = scope;
  for (const [name, value] of Object.entries({ ownerId, sessionId, method, operationId })) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw invalid(`buildOpKey: ${name} must be a non-empty string`);
    }
  }
  return JSON.stringify([ownerId, sessionId, method, operationId]);
}

function hashPayload(payload) {
  let canonical;
  try {
    canonical = stableStringify(payload);
  } catch (error) {
    if (error instanceof MemoryRuleError) throw error;
    throw invalid('executeOperation: payload must be a canonical JSON-compatible value');
  }
  return createHash('sha256').update(canonical).digest('hex');
}

// ---- safe idempotency receipts -------------------------------------------
//
// am_idempotency.result_json carries only ids / short codes / digests and
// numbers or flags. It must never hold MemoryRecord/Appraisal/Question text
// (herWords, gist, quote, candidate, gap, ...). The default projection below
// is a key whitelist; callers may pass their own `summarizeResult`, which is
// additionally checked so a body-bearing field cannot be persisted by mistake.
const SAFE_SUMMARY_STRING_KEYS = new Set([
  'id',
  'ids',
  'at',
  'code',
  'entry',
  'deduped',
  'replayed',
  'state',
  'status',
  // FM-08: enum that says whether deletion_residual came from a complete
  // body-text scan or is only structural/previous-scan evidence (never prose).
  'deletion_residual_status',
  'decision',
  'kind',
  'domain',
  'sensitivity',
  'verification',
  'via',
  'attestation',
  'origin',
  'relation',
  'scope',
  'trigger',
  'actor',
  'objectType',
  'severity',
  'digest',
  'sha256',
  'hash',
  'revision',
  'rev',
  'version',
]);
const SAFE_SUMMARY_STRING_SUFFIX = /(?:Id|Ids|At|Version|Digest|Hash)$/;
const BODY_TEXT_KEYS = new Set([
  'herWords',
  'gist',
  'quote',
  'text',
  'title',
  'url',
  'whyNow',
  'whyInteresting',
  'gap',
  'candidate',
  'context',
  'contextSnippet',
  'observedCue',
  'snippet',
  'detail',
]);

function isSafeSummaryStringKey(key) {
  return SAFE_SUMMARY_STRING_KEYS.has(key) || SAFE_SUMMARY_STRING_SUFFIX.test(key);
}

function sanitizeSummaryValue(value, key, ancestors) {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return isSafeSummaryStringKey(key) ? value : undefined;
  if (value instanceof Date) {
    return isSafeSummaryStringKey(key) ? value.toISOString() : undefined;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw invalid('safeResultSummary: circular structure');
    ancestors.add(value);
    const out = [];
    for (const item of value) {
      const sanitized = sanitizeSummaryValue(item, key, ancestors);
      if (sanitized !== undefined) out.push(sanitized);
    }
    ancestors.delete(value);
    return out;
  }
  if (value !== null && typeof value === 'object') {
    if (ancestors.has(value)) throw invalid('safeResultSummary: circular structure');
    ancestors.add(value);
    const out = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      if (BODY_TEXT_KEYS.has(childKey)) continue;
      const sanitized = sanitizeSummaryValue(childValue, childKey, ancestors);
      if (sanitized !== undefined) out[childKey] = sanitized;
    }
    ancestors.delete(value);
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return undefined;
}

/**
 * Default durable projection of an operation result: booleans, finite
 * numbers, nulls, ids (`id`/`ids`/`*Id`/`*Ids`), code/enum strings and
 * digests/versions/timestamps. Body-bearing keys are always dropped.
 * Use this as the reference for a caller-supplied `summarizeResult`.
 *
 * @param {unknown} result
 * @returns {unknown}
 */
export function safeResultSummary(result) {
  const summary = sanitizeSummaryValue(result, '', new Set());
  return summary === undefined ? null : summary;
}

function assertNoBodyFields(value, ancestors = new Set()) {
  if (value === null || typeof value !== 'object') return;
  if (ancestors.has(value)) throw invalid('summarizeResult: receipt must not be circular');
  ancestors.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoBodyFields(item, ancestors);
  } else {
    for (const [key, item] of Object.entries(value)) {
      if (BODY_TEXT_KEYS.has(key)) {
        throw invalid(`summarizeResult: receipt must not persist body field ${key}`);
      }
      assertNoBodyFields(item, ancestors);
    }
  }
  ancestors.delete(value);
}

// Each descriptor lists every SELECT-able column. `json`/`booleans` name the
// camelCase fields that need a value conversion. `readOnly` marks generated
// columns (am_record.learned_at) that may be read but never written.
const DEFS = {
  interest: {
    table: 'am_interest',
    pk: 'id',
    columns: {
      id: 'id',
      herWords: 'her_words',
      whyInteresting: 'why_interesting',
      fromEventIds: 'from_event_ids',
      state: 'state',
      seenAt: 'seen_at',
      reopenedFrom: 'reopened_from',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    json: ['fromEventIds'],
  },
  question: {
    table: 'am_question',
    pk: 'id',
    columns: {
      id: 'id',
      interestId: 'interest_id',
      text: 'text',
      herWords: 'her_words',
      gap: 'gap',
      expectedInfoGain: 'expected_info_gain',
      learnability: 'learnability',
      cost: 'cost',
      whyNow: 'why_now',
      origin: 'origin',
      originRef: 'origin_ref',
      state: 'state',
      askCount: 'ask_count',
      lastShownTurnId: 'last_shown_turn_id',
      nextReviewAt: 'next_review_at',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    json: ['gap', 'cost'],
  },
  inquiry: {
    table: 'am_inquiry',
    pk: 'id',
    columns: {
      id: 'id',
      questionId: 'question_id',
      trigger: 'trigger',
      state: 'state',
      budget: 'budget',
      used: 'used',
      steps: 'steps',
      policyVersion: 'policy_version',
      startedAt: 'started_at',
      endedAt: 'ended_at',
      stopReason: 'stop_reason',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    json: ['budget', 'used', 'steps'],
  },
  evidence: {
    table: 'am_evidence',
    pk: 'id',
    columns: {
      id: 'id',
      questionId: 'question_id',
      inquiryId: 'inquiry_id',
      kind: 'kind',
      url: 'url',
      title: 'title',
      quote: 'quote',
      accessedAt: 'accessed_at',
      verification: 'verification',
      snapshotHash: 'snapshot_hash',
      snapshotRef: 'snapshot_ref',
      sourceRef: 'source_ref',
      credibility: 'credibility',
      staleAt: 'stale_at',
      supersedes: 'supersedes',
      state: 'state',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
  },
  appraisal: {
    table: 'am_appraisal',
    pk: 'id',
    columns: {
      id: 'id',
      questionId: 'question_id',
      inquiryId: 'inquiry_id',
      recordId: 'record_id',
      at: 'at',
      herWords: 'her_words',
      curious: 'curious',
      resolved: 'resolved',
      scores: 'scores',
      decision: 'decision',
      candidate: 'candidate',
      confidenceAfter: 'confidence_after',
      source: 'source',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    json: ['scores', 'candidate'],
    booleans: ['curious', 'resolved'],
  },
  record: {
    table: 'am_record',
    pk: 'id',
    columns: {
      id: 'id',
      kind: 'kind',
      entry: 'entry',
      domain: 'domain',
      gist: 'gist',
      herWords: 'her_words',
      anchorKind: 'anchor_kind',
      anchorSourceRef: 'anchor_source_ref',
      ownerConfirmed: 'owner_confirmed',
      reviewAt: 'review_at',
      pinned: 'pinned',
      paused: 'paused',
      sensitivity: 'sensitivity',
      fromQuestionId: 'from_question_id',
      confidence: 'confidence',
      importance: 'importance',
      storageStrength: 'storage_strength',
      retrievalStrength: 'retrieval_strength',
      state: 'state',
      validFrom: 'valid_from',
      validTo: 'valid_to',
      expiresAt: 'expires_at',
      supersedes: 'supersedes',
      supersededBy: 'superseded_by',
      scope: 'scope',
      propositionId: 'proposition_id',
      curiosityState: 'curiosity_state',
      lastTouchedAt: 'last_touched_at',
      touchCount: 'touch_count',
      touchKinds: 'touch_kinds',
      downgradedAt: 'downgraded_at',
      policyVersion: 'policy_version',
      createdAt: 'created_at',
      learnedAt: 'learned_at',
      updatedAt: 'updated_at',
    },
    json: ['touchKinds'],
    booleans: ['ownerConfirmed', 'pinned', 'paused'],
    readOnly: ['learnedAt'],
  },
  touch: {
    table: 'am_touch',
    pk: 'id',
    columns: {
      id: 'id',
      recordId: 'record_id',
      questionId: 'question_id',
      inquiryId: 'inquiry_id',
      evidenceId: 'evidence_id',
      via: 'via',
      success: 'success',
      attestation: 'attestation',
      at: 'at',
      opKey: 'op_key',
      sourceRef: 'source_ref',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    booleans: ['success'],
  },
  contradiction: {
    table: 'am_contradiction',
    pk: 'id',
    columns: {
      id: 'id',
      questionId: 'question_id',
      state: 'state',
      resolution: 'resolution',
      followUpQuestionId: 'follow_up_question_id',
      detectedAt: 'detected_at',
      recordIds: 'record_ids',
      evidenceIds: 'evidence_ids',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    json: ['recordIds', 'evidenceIds'],
  },
  associationEdge: {
    table: 'am_association_edge',
    pk: 'id',
    columns: {
      id: 'id',
      fromRecordId: 'from_record_id',
      toRecordId: 'to_record_id',
      relation: 'relation',
      why: 'why',
      strength: 'strength',
      coActivationCount: 'co_activation_count',
      lastActivatedAt: 'last_activated_at',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
  },
  encounter: {
    table: 'am_encounter',
    pk: 'id',
    columns: {
      id: 'id',
      sourceKind: 'source_kind',
      sourceRef: 'source_ref',
      occurredAt: 'occurred_at',
      observedCue: 'observed_cue',
      contextSnippet: 'context_snippet',
      entityKeys: 'entity_keys',
      noveltySignal: 'novelty_signal',
      state: 'state',
      ttlAt: 'ttl_at',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    json: ['entityKeys', 'noveltySignal'],
  },
  doNotMention: {
    table: 'am_do_not_mention',
    pk: 'id',
    columns: {
      id: 'id',
      scope: 'scope',
      target: 'target',
      source: 'source',
      createdAt: 'created_at',
      expiresAt: 'expires_at',
      state: 'state',
      revokedAt: 'revoked_at',
      updatedAt: 'updated_at',
    },
    json: ['target'],
  },
  audit: {
    table: 'am_audit',
    pk: 'id',
    columns: {
      id: 'id',
      at: 'at',
      actor: 'actor',
      action: 'action',
      objectType: 'object_type',
      objectId: 'object_id',
      beforeHash: 'before_hash',
      afterHash: 'after_hash',
      policyVersion: 'policy_version',
      note: 'note',
    },
  },
  tombstone: {
    table: 'am_tombstone',
    pk: 'recordId',
    columns: {
      recordId: 'record_id',
      action: 'action',
      at: 'at',
      reasonHash: 'reason_hash',
    },
  },
};

function fieldOf(def, key) {
  if (Object.hasOwn(def.columns, key)) return key;
  for (const [field, column] of Object.entries(def.columns)) {
    if (column === key) return field;
  }
  return null;
}

function encodeField(def, field, value) {
  if (value === undefined) return undefined;
  if ((def.json ?? []).includes(field)) {
    if (value === null) return null;
    if (typeof value === 'string') return value; // already-encoded JSON text
    return JSON.stringify(value);
  }
  if ((def.booleans ?? []).includes(field)) {
    if (value === true) return 1;
    if (value === false) return 0;
    return value;
  }
  if (value instanceof Date) return value.toISOString();
  return value;
}

function collectFields(def, input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid(`${def.table}: row or patch must be an object`);
  }
  const fields = [];
  for (const [rawKey, rawValue] of Object.entries(input)) {
    const field = fieldOf(def, rawKey);
    if (field === null) {
      throw invalid(`${def.table}: unknown column ${JSON.stringify(rawKey)}`);
    }
    if (rawValue === undefined) continue;
    if ((def.readOnly ?? []).includes(field)) {
      throw invalid(`${def.table}.${def.columns[field]} is a generated read-only column`);
    }
    fields.push([field, encodeField(def, field, rawValue)]);
  }
  return fields;
}

function hydrate(def, row) {
  if (row === undefined || row === null) return null;
  const out = {};
  for (const [field, column] of Object.entries(def.columns)) {
    let value = row[column];
    if ((def.json ?? []).includes(field) && typeof value === 'string') {
      value = JSON.parse(value); // the schema CHECK guarantees valid JSON here
    }
    if ((def.booleans ?? []).includes(field)) value = value === 1 || value === true;
    out[field] = value;
  }
  return out;
}

function quoteIdent(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/**
 * Persistent repository for the 16 canonical am_* tables.
 *
 * Construction takes a database filename (normal production use) or an
 * already-open DatabaseSync from sqlite.openDb(). When given a filename the
 * repository opens the connection with openDb(), applies pending migrations,
 * and owns/closes it. A passed DatabaseSync is also owned by the repository:
 * close() closes it. There is no general SQL/query escape hatch; the narrow
 * getRawConnection() accessor exists only for trusted in-process derived-index
 * maintenance (M15-03 Indexer), which needs the same connection for its own
 * FTS5 table and am_meta observability keys.
 */
export class Repository {
  #db;
  #now;
  #summarizeResult;
  #txDepth = 0;
  #savepointSeq = 0;

  /**
   * @param {string | import('node:sqlite').DatabaseSync} source
   * @param {{
   *   migrate?: boolean,
   *   migrationsDir?: string,
   *   now?: () => unknown,
   *   summarizeResult?: (result: unknown, context: { opKey: string, method: string }) => unknown,
   * }} [options]
   */
  constructor(source, options = {}) {
    if (options.summarizeResult !== undefined && typeof options.summarizeResult !== 'function') {
      throw invalid('Repository: summarizeResult must be a function');
    }
    if (typeof source === 'string' && source.length > 0) {
      this.#db = openDb(source);
      try {
        if (options.migrate !== false) {
          applyMigrations(
            this.#db,
            options.migrationsDir === undefined ? undefined : { migrationsDir: options.migrationsDir },
          );
        }
      } catch (error) {
        closeDb(this.#db);
        throw error;
      }
    } else if (
      source !== null
      && typeof source === 'object'
      && typeof source.prepare === 'function'
      && typeof source.exec === 'function'
    ) {
      this.#db = source;
      if (options.migrate !== false) applyMigrations(this.#db);
    } else {
      throw new TypeError('Repository requires a non-empty database path or an open DatabaseSync');
    }
    this.#now = typeof options.now === 'function' ? options.now : () => new Date().toISOString();
    this.#summarizeResult = options.summarizeResult ?? null;
  }

  /** @returns {boolean} */
  get isOpen() {
    return Boolean(this.#db && this.#db.isOpen);
  }

  /** Close the owned SQLite connection. Safe to call more than once. */
  close() {
    if (this.#db && this.#db.isOpen) closeDb(this.#db);
  }

  /**
   * M15-03: trusted in-process access to the SAME synchronous SQLite
   * connection for derived-index maintenance (src/indexer/indexer.mjs).
   * This is infrastructure, not a canonical data API: it transfers neither
   * ownership nor the right to close the handle, and callers must not use it
   * to write canonical am_* rows. The indexer only creates/replaces its
   * derived `record_index_fts` table and writes `index_*` am_meta metrics.
   * @returns {import('node:sqlite').DatabaseSync}
   */
  getRawConnection() {
    return this.#requireDb();
  }

  #requireDb() {
    if (!this.#db || this.#db.isOpen !== true) {
      throw new MemoryRuleError('UNAVAILABLE', 'repository is closed');
    }
    return this.#db;
  }

  /** Generate a fresh opaque id (same helper as the exported newId). */
  getId(prefix = 'id') {
    return newId(prefix);
  }

  /**
   * Run a synchronous callback in one transaction. At top level this is
   * BEGIN IMMEDIATE; nested calls use SAVEPOINTs. The callback receives this
   * repository (the tx object). A Promise return is rejected and rolled back.
   *
   * @template T
   * @param {(tx: Repository) => T} fn
   * @returns {T}
   */
  transaction(fn) {
    if (typeof fn !== 'function') throw invalid('Repository.transaction: fn must be a function');
    const db = this.#requireDb();

    if (this.#txDepth === 0) {
      db.exec('BEGIN IMMEDIATE');
      this.#txDepth = 1;
      try {
        const result = fn(this);
        if (isPromiseLike(result)) {
          throw invalid('Repository.transaction: callback must be synchronous');
        }
        db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // COMMIT/ROLLBACK may already have ended the transaction.
        }
        throw error;
      } finally {
        this.#txDepth = 0;
      }
    }

    const savepoint = `am_repository_sp_${++this.#savepointSeq}`;
    db.exec(`SAVEPOINT ${savepoint}`);
    this.#txDepth += 1;
    try {
      const result = fn(this);
      if (isPromiseLike(result)) {
        throw invalid('Repository.transaction: callback must be synchronous');
      }
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } catch {
        // Best-effort: the outer transaction will still roll back on error.
      }
      throw error;
    } finally {
      this.#txDepth -= 1;
    }
  }

  /**
   * Idempotent operation envelope.
   *
   * Inside one BEGIN IMMEDIATE transaction: read/claim the opKey row, run
   * fn(tx), then persist only the safe receipt summary. Same opKey + method
   * + canonical payload returns that summary with replayed:true and fn is
   * not called. A different method or payload throws MemoryRuleError with
   * code `STALE` and a cause whose code is `OPKEY_CONFLICT` (message also
   * starts with OPKEY_CONFLICT). Any failure rolls back the placeholder and
   * every business write; the same key may then be retried. A committed NULL
   * placeholder is also retried instead of becoming a permanent UNAVAILABLE.
   *
   * `result` is always the safe summary (first call and replay), never the
   * raw return value of fn: by default safeResultSummary() keeps only
   * ids/codes/flags/digests/numbers; request.summarizeResult or the
   * Repository `summarizeResult` option replaces that projection. Callers
   * reload canonical objects by id after the call returns. fn must be
   * synchronous and its raw return must be JSON-serialisable.
   *
   * @param {{
   *   opKey: string,
   *   method: string,
   *   payload?: unknown,
   *   at?: unknown,
   *   summarizeResult?: (result: unknown, context: { opKey: string, method: string }) => unknown,
   * }} request
   * @param {(tx: Repository) => unknown} fn
   * @returns {{ replayed: boolean, result: unknown }}
   */
  executeOperation(request, fn) {
    if (request === null || typeof request !== 'object' || Array.isArray(request)) {
      throw invalid('executeOperation: request must be an object');
    }
    const { opKey, method, payload, at, summarizeResult: requestSummarizer } = request;
    if (typeof opKey !== 'string' || opKey.trim().length === 0) {
      throw invalid('executeOperation: opKey must be a non-empty string');
    }
    if (typeof method !== 'string' || method.trim().length === 0) {
      throw invalid('executeOperation: method must be a non-empty string');
    }
    if (typeof fn !== 'function') {
      throw invalid('executeOperation: fn must be a function');
    }
    if (requestSummarizer !== undefined && typeof requestSummarizer !== 'function') {
      throw invalid('executeOperation: summarizeResult must be a function');
    }
    const payloadHash = hashPayload(payload);
    const createdAt = at === undefined ? toIsoTime(this.#now(), 'now') : toIsoTime(at, 'at');

    return this.transaction(() => {
      const db = this.#requireDb();
      const existing = db
        .prepare(
          'SELECT method, payload_hash AS payloadHash, result_json AS resultJson FROM am_idempotency WHERE op_key = ?',
        )
        .get(opKey);

      if (existing) {
        if (existing.method !== method || existing.payloadHash !== payloadHash) {
          const cause = new MemoryRuleError(
            'OPKEY_CONFLICT',
            `opKey ${JSON.stringify(opKey)} was already used with a different method or payload`,
          );
          throw new MemoryRuleError('STALE', `OPKEY_CONFLICT: ${cause.message}`, { cause });
        }
        if (existing.resultJson !== null) {
          return { replayed: true, result: JSON.parse(existing.resultJson) };
        }
        // A committed NULL placeholder (legacy or crash-recovery path) is a
        // reservation, not a completed receipt: retry fn under this lock and
        // fill the same row. The row is only visible after a partial commit,
        // which the normal single-transaction path never produces.
      } else {
        db.prepare(
          `INSERT INTO am_idempotency (op_key, method, payload_hash, result_json, created_at)
           VALUES (?, ?, ?, NULL, ?)`,
        ).run(opKey, method, payloadHash, createdAt);
      }

      const rawResult = fn(this);
      if (isPromiseLike(rawResult)) {
        throw invalid('executeOperation: fn must be synchronous');
      }

      // Keep the contract that the callback must return a JSON-compatible
      // value (an unsupported raw value is a programmer error, not a silent
      // drop), then project it to the safe receipt.
      try {
        const rawJson = JSON.stringify(rawResult === undefined ? null : rawResult);
        if (rawJson === undefined) throw invalid('executeOperation: result must be JSON-serializable');
      } catch (error) {
        if (error instanceof MemoryRuleError) throw error;
        throw invalid('executeOperation: result must be JSON-serializable');
      }

      const summarize = requestSummarizer ?? this.#summarizeResult ?? safeResultSummary;
      let summary;
      try {
        summary = summarize(rawResult, { opKey, method });
      } catch (error) {
        if (error instanceof MemoryRuleError) throw error;
        throw invalid(`executeOperation: summarizeResult failed: ${error.message}`);
      }
      if (summary === undefined) summary = null;
      assertNoBodyFields(summary);

      let json;
      try {
        json = JSON.stringify(summary);
      } catch {
        throw invalid('executeOperation: summary must be JSON-serializable');
      }
      if (json === undefined) throw invalid('executeOperation: summary must be JSON-serializable');
      const normalized = JSON.parse(json);

      db.prepare('UPDATE am_idempotency SET result_json = ? WHERE op_key = ?').run(json, opKey);
      return { replayed: false, result: normalized };
    });
  }

  /** Read an idempotency receipt (the stored result is the safe summary only). */
  getIdempotency(opKey) {
    const row = this.#requireDb()
      .prepare(
        `SELECT op_key AS opKey, method, payload_hash AS payloadHash,
                result_json AS resultJson, created_at AS createdAt
         FROM am_idempotency WHERE op_key = ?`,
      )
      .get(opKey);
    if (!row) return null;
    return {
      opKey: row.opKey,
      method: row.method,
      payloadHash: row.payloadHash,
      pending: row.resultJson === null,
      result: row.resultJson === null ? null : JSON.parse(row.resultJson),
      createdAt: row.createdAt,
    };
  }

  // ---- generic row primitives -------------------------------------------

  #insert(entity, row) {
    const def = DEFS[entity];
    return this.transaction(() => {
      const db = this.#requireDb();
      const fields = collectFields(def, row);
      const pk = fields.find(([field]) => field === def.pk);
      if (!pk || pk[1] === null || pk[1] === undefined) {
        throw invalid(`${def.table}: insert requires primary key field ${def.pk}`);
      }
      if (fields.length === 0) throw invalid(`${def.table}: insert requires at least one field`);
      const columns = fields.map(([field]) => quoteIdent(def.columns[field]));
      const sql = `INSERT INTO ${def.table} (${columns.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`;
      db.prepare(sql).run(...fields.map(([, value]) => value));
      const stored = db
        .prepare(`SELECT * FROM ${def.table} WHERE ${quoteIdent(def.columns[def.pk])} = ?`)
        .get(pk[1]);
      return hydrate(def, stored);
    });
  }

  #get(entity, id) {
    const def = DEFS[entity];
    const row = this.#requireDb()
      .prepare(`SELECT * FROM ${def.table} WHERE ${quoteIdent(def.columns[def.pk])} = ?`)
      .get(id);
    return hydrate(def, row);
  }

  #update(entity, id, patch) {
    const def = DEFS[entity];
    if (typeof id !== 'string' || id.length === 0) {
      throw invalid(`${def.table}: id must be a non-empty string`);
    }
    return this.transaction(() => {
      const db = this.#requireDb();
      const fields = collectFields(def, patch).filter(([field, value]) => {
        if (field === def.pk) {
          if (value !== id) throw invalid(`${def.table}: primary key ${def.pk} cannot be changed`);
          return false;
        }
        return true;
      });
      if (fields.length > 0) {
        const sets = fields.map(([field]) => `${quoteIdent(def.columns[field])} = ?`).join(', ');
        db.prepare(
          `UPDATE ${def.table} SET ${sets} WHERE ${quoteIdent(def.columns[def.pk])} = ?`,
        ).run(...fields.map(([, value]) => value), id);
      }
      const row = db
        .prepare(`SELECT * FROM ${def.table} WHERE ${quoteIdent(def.columns[def.pk])} = ?`)
        .get(id);
      return hydrate(def, row);
    });
  }

  #find(entity, filter = {}) {
    const def = DEFS[entity];
    const db = this.#requireDb();
    if (filter === null) filter = {};
    if (typeof filter !== 'object' || Array.isArray(filter)) {
      throw invalid(`${def.table}: filter must be an object`);
    }
    const { limit, offset, orderBy, descending, direction, ...criteria } = filter;
    if (direction !== undefined && direction !== 'asc' && direction !== 'desc') {
      throw invalid(`${def.table}: direction must be "asc" or "desc"`);
    }
    if (descending !== undefined && typeof descending !== 'boolean') {
      throw invalid(`${def.table}: descending must be a boolean`);
    }
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) {
      throw invalid(`${def.table}: limit must be a non-negative integer`);
    }
    if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
      throw invalid(`${def.table}: offset must be a non-negative integer`);
    }

    const clauses = [];
    const params = [];
    for (const [rawKey, rawValue] of Object.entries(criteria)) {
      if (rawValue === undefined) continue;
      const field = fieldOf(def, rawKey);
      if (field === null) {
        throw invalid(`${def.table}: unknown filter column ${JSON.stringify(rawKey)}`);
      }
      const column = quoteIdent(def.columns[field]);
      if (rawValue === null) {
        clauses.push(`${column} IS NULL`);
      } else if (Array.isArray(rawValue)) {
        if (rawValue.length === 0) {
          clauses.push('0');
        } else {
          clauses.push(`${column} IN (${rawValue.map(() => '?').join(', ')})`);
          for (const item of rawValue) params.push(encodeField(def, field, item));
        }
      } else {
        clauses.push(`${column} = ?`);
        params.push(encodeField(def, field, rawValue));
      }
    }

    let orderColumn = 'rowid';
    if (orderBy !== undefined) {
      const field = fieldOf(def, orderBy);
      if (field === null) throw invalid(`${def.table}: unknown orderBy column ${JSON.stringify(orderBy)}`);
      orderColumn = quoteIdent(def.columns[field]);
    }
    const isDescending = descending === true || direction === 'desc';

    let sql = `SELECT * FROM ${def.table}`;
    if (clauses.length > 0) sql += ` WHERE ${clauses.join(' AND ')}`;
    sql += ` ORDER BY ${orderColumn} ${isDescending ? 'DESC' : 'ASC'}`;
    if (limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(limit);
      if (offset !== undefined) {
        sql += ' OFFSET ?';
        params.push(offset);
      }
    } else if (offset !== undefined) {
      sql += ' LIMIT -1 OFFSET ?';
      params.push(offset);
    }
    return db.prepare(sql).all(...params).map((row) => hydrate(def, row));
  }

  // ---- interest / question / inquiry ------------------------------------

  insertInterest(interest) { return this.#insert('interest', interest); }
  getInterest(id) { return this.#get('interest', id); }
  updateInterest(id, patch) { return this.#update('interest', id, patch); }
  findInterests(filter) { return this.#find('interest', filter); }

  insertQuestion(question) { return this.#insert('question', question); }
  getQuestion(id) { return this.#get('question', id); }
  updateQuestion(id, patch) { return this.#update('question', id, patch); }
  findQuestions(filter) { return this.#find('question', filter); }

  /**
   * Find a not-yet-closed question for the same interest.
   * Pass `interestId`, or both `herWords` and `whyInteresting` (exact match
   * across all am_interest rows). Default states are open/in_check, the
   * schema's "live" pair; pass `states` (e.g. with 'parked') to widen.
   */
  findLiveQuestionByInterest(filter = {}) {
    if (filter === null || typeof filter !== 'object' || Array.isArray(filter)) {
      throw invalid('findLiveQuestionByInterest: filter must be an object');
    }
    const allowed = new Set(['interestId', 'herWords', 'whyInteresting', 'states']);
    for (const key of Object.keys(filter)) {
      if (!allowed.has(key)) {
        throw invalid(`findLiveQuestionByInterest: unknown filter key ${JSON.stringify(key)}`);
      }
    }
    const db = this.#requireDb();
    const states = filter.states === undefined ? ['open', 'in_check'] : filter.states;
    if (
      !Array.isArray(states)
      || states.length === 0
      || states.some((state) => typeof state !== 'string' || state.length === 0)
    ) {
      throw invalid('findLiveQuestionByInterest: states must be a non-empty array of strings');
    }

    let interestIds;
    if (filter.interestId !== undefined) {
      if (typeof filter.interestId !== 'string' || filter.interestId.length === 0) {
        throw invalid('findLiveQuestionByInterest: interestId must be a non-empty string');
      }
      interestIds = [filter.interestId];
    } else if (typeof filter.herWords === 'string' && typeof filter.whyInteresting === 'string') {
      interestIds = db
        .prepare('SELECT id FROM am_interest WHERE her_words = ? AND why_interesting = ? ORDER BY rowid')
        .all(filter.herWords, filter.whyInteresting)
        .map((row) => row.id);
    } else {
      throw invalid(
        'findLiveQuestionByInterest requires interestId or both herWords and whyInteresting',
      );
    }
    if (interestIds.length === 0) return null;

    const sql = `SELECT * FROM am_question
      WHERE interest_id IN (${interestIds.map(() => '?').join(', ')})
        AND state IN (${states.map(() => '?').join(', ')})
      ORDER BY rowid ASC LIMIT 1`;
    const row = db.prepare(sql).get(...interestIds, ...states);
    return hydrate(DEFS.question, row);
  }

  insertInquiry(inquiry) { return this.#insert('inquiry', inquiry); }
  getInquiry(id) { return this.#get('inquiry', id); }
  updateInquiry(id, patch) { return this.#update('inquiry', id, patch); }
  findInquiries(filter) { return this.#find('inquiry', filter); }

  // ---- evidence / appraisal / record ------------------------------------

  insertEvidence(evidence) { return this.#insert('evidence', evidence); }
  getEvidence(id) { return this.#get('evidence', id); }
  updateEvidence(id, patch) { return this.#update('evidence', id, patch); }
  findEvidence(filter) { return this.#find('evidence', filter); }
  listEvidenceForQuestion(questionId) { return this.#find('evidence', { questionId }); }
  listEvidenceForInquiry(inquiryId) { return this.#find('evidence', { inquiryId }); }

  insertAppraisal(appraisal) { return this.#insert('appraisal', appraisal); }
  getAppraisal(id) { return this.#get('appraisal', id); }
  updateAppraisal(id, patch) { return this.#update('appraisal', id, patch); }
  findAppraisals(filter) { return this.#find('appraisal', filter); }

  insertRecord(record) { return this.#insert('record', record); }
  getRecord(id) { return this.#get('record', id); }
  updateRecord(id, patch) { return this.#update('record', id, patch); }
  findRecords(filter) { return this.#find('record', filter); }

  /**
   * FM-11: minimal read for the per-projection touch-side-effect telemetry.
   * Returns only id + the four compared touch fields (never gist/herWords),
   * optionally a bounded rowid window or an explicit id set. Callers pass the
   * same ids to the after-read so a rotating sample stays comparable.
   */
  findRecordTouchFields({ limit, offset, ids } = {}) {
    const db = this.#requireDb();
    const columns = 'id, last_touched_at AS lastTouchedAt, touch_count AS touchCount, '
      + 'curiosity_state AS curiosityState, touch_kinds AS touchKinds';
    let rows;
    if (Array.isArray(ids)) {
      if (ids.length === 0) return [];
      const placeholders = ids.map(() => '?').join(', ');
      rows = db
        .prepare(`SELECT ${columns} FROM am_record WHERE id IN (${placeholders})`)
        .all(...ids);
    } else {
      let sql = `SELECT ${columns} FROM am_record ORDER BY rowid ASC`;
      const params = [];
      if (Number.isInteger(limit) && limit >= 0) {
        sql += ' LIMIT ?';
        params.push(limit);
      }
      if (Number.isInteger(offset) && offset > 0) {
        sql += ' OFFSET ?';
        params.push(offset);
      }
      rows = db.prepare(sql).all(...params);
    }
    return rows.map((row) => {
      let touchKinds = row.touchKinds;
      if (typeof touchKinds === 'string') {
        try {
          touchKinds = JSON.parse(touchKinds);
        } catch {
          touchKinds = null;
        }
      }
      return {
        id: row.id,
        lastTouchedAt: row.lastTouchedAt,
        touchCount: row.touchCount,
        curiosityState: row.curiosityState,
        touchKinds,
      };
    });
  }

  getRecordWithEvidence(id) {
    const record = this.#get('record', id);
    if (!record) return null;
    return { ...record, evidenceIds: this.listRecordEvidence(id) };
  }

  // ---- record <-> evidence join -----------------------------------------

  /** Link one or more evidence ids to a record; duplicates are ignored. */
  linkRecordEvidence(recordId, evidenceIds) {
    if (typeof recordId !== 'string' || recordId.length === 0) {
      throw invalid('linkRecordEvidence: recordId must be a non-empty string');
    }
    const ids = typeof evidenceIds === 'string' ? [evidenceIds] : evidenceIds;
    if (
      !Array.isArray(ids)
      || ids.some((id) => typeof id !== 'string' || id.length === 0)
    ) {
      throw invalid('linkRecordEvidence: evidenceIds must be a non-empty string or an array of ids');
    }
    return this.transaction(() => {
      const db = this.#requireDb();
      const insert = db.prepare(
        'INSERT OR IGNORE INTO am_record_evidence (record_id, evidence_id) VALUES (?, ?)',
      );
      for (const evidenceId of ids) insert.run(recordId, evidenceId);
      return this.listRecordEvidence(recordId);
    });
  }

  /** Alias supporting a single evidence id (or an array). */
  linkEvidence(recordId, evidenceIdOrIds) {
    return this.linkRecordEvidence(recordId, evidenceIdOrIds);
  }

  unlinkEvidence(recordId, evidenceId) {
    return this.transaction(() => {
      const result = this.#requireDb()
        .prepare('DELETE FROM am_record_evidence WHERE record_id = ? AND evidence_id = ?')
        .run(recordId, evidenceId);
      return result.changes > 0;
    });
  }

  listRecordEvidence(recordId) {
    const rows = this.#requireDb()
      .prepare('SELECT evidence_id AS evidenceId FROM am_record_evidence WHERE record_id = ? ORDER BY rowid')
      .all(recordId);
    return rows.map((row) => row.evidenceId);
  }

  listEvidenceForRecord(recordId) {
    const rows = this.#requireDb()
      .prepare(
        `SELECT e.* FROM am_evidence e
         JOIN am_record_evidence re ON re.evidence_id = e.id
         WHERE re.record_id = ? ORDER BY re.rowid`,
      )
      .all(recordId);
    return rows.map((row) => hydrate(DEFS.evidence, row));
  }

  /**
   * Records that cite this Evidence (the reverse of listEvidenceForRecord).
   * Used by the evidence-lifecycle retract/stale/restore path to recompute
   * confidence and active eligibility for every affected record in the same
   * transaction. Read-only canonical API; ordering follows the link rowid.
   */
  listRecordsForEvidence(evidenceId) {
    const rows = this.#requireDb()
      .prepare(
        `SELECT r.* FROM am_record r
         JOIN am_record_evidence re ON re.record_id = r.id
         WHERE re.evidence_id = ? ORDER BY re.rowid`,
      )
      .all(evidenceId);
    return rows.map((row) => hydrate(DEFS.record, row));
  }

  // ---- touch / contradiction / association ------------------------------

  insertTouch(touch) { return this.#insert('touch', touch); }
  getTouch(id) { return this.#get('touch', id); }
  updateTouch(id, patch) { return this.#update('touch', id, patch); }
  findTouches(filter) { return this.#find('touch', filter); }
  getTouchByOpKey(opKey) { return this.#find('touch', { opKey })[0] ?? null; }

  insertContradiction(contradiction) { return this.#insert('contradiction', contradiction); }
  getContradiction(id) { return this.#get('contradiction', id); }
  updateContradiction(id, patch) { return this.#update('contradiction', id, patch); }
  findContradictions(filter) { return this.#find('contradiction', filter); }

  insertAssociationEdge(edge) { return this.#insert('associationEdge', edge); }
  getAssociationEdge(id) { return this.#get('associationEdge', id); }
  updateAssociationEdge(id, patch) { return this.#update('associationEdge', id, patch); }
  findAssociationEdges(filter) { return this.#find('associationEdge', filter); }

  // ---- encounter / do-not-mention / audit / tombstone / meta ------------

  insertEncounter(encounter) { return this.#insert('encounter', encounter); }
  getEncounter(id) { return this.#get('encounter', id); }
  updateEncounter(id, patch) { return this.#update('encounter', id, patch); }
  findEncounters(filter) { return this.#find('encounter', filter); }

  insertDoNotMention(entry) { return this.#insert('doNotMention', entry); }
  getDoNotMention(id) { return this.#get('doNotMention', id); }
  updateDoNotMention(id, patch) { return this.#update('doNotMention', id, patch); }
  findDoNotMentions(filter) { return this.#find('doNotMention', filter); }

  insertAudit(audit) { return this.#insert('audit', audit); }
  getAudit(id) { return this.#get('audit', id); }
  findAudits(filter) { return this.#find('audit', filter); }

  insertTombstone(tombstone) { return this.#insert('tombstone', tombstone); }
  getTombstone(recordId) { return this.#get('tombstone', recordId); }

  getMeta(key) {
    const row = this.#requireDb().prepare('SELECT value FROM am_meta WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  setMeta(key, value) {
    if (typeof key !== 'string' || key.length === 0) {
      throw invalid('setMeta: key must be a non-empty string');
    }
    if (typeof value !== 'string') throw invalid('setMeta: value must be a string');
    this.transaction(() => {
      this.#requireDb()
        .prepare(
          `INSERT INTO am_meta (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(key, value);
    });
    return { key, value };
  }

  listMeta() {
    return Object.fromEntries(
      this.#requireDb().prepare('SELECT key, value FROM am_meta ORDER BY key').all()
        .map((row) => [row.key, row.value]),
    );
  }
}
