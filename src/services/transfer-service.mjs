/**
 * M2-02 — portable memory transfer, six-step snapshot chain (local).
 *
 * fish 1.3.5 drives a transfer from its own owner-confirmed settings flow
 * (lib/memory-transaction.js):
 *
 *   prepared → backed-up → staged → source-removed → activated → complete
 *
 * and calls the endpoints' handle.transfer methods in this order:
 *
 *   source.freeze() → source.exportSnapshot() → source.backup(snapshot, tx) /
 *   target.backup(snapshot, tx) → target.stage(snapshot, tx) →
 *   source.removeSource(snapshot, tx) → target.activate(tx)
 *
 * This module is the provider-side local endpoint implementation for ONE
 * handle. It does not switch any backend, does not call descriptor.setEnabled /
 * requestConnection and never starts a transfer by itself. Every step is
 * authorized by THIS provider's owner boundary:
 *   - an explicit owner:desk Session-Gate authorization (sessionId + context,
 *     via the injected `authorize` callback), or
 *   - the owner-confirmed pending fish transfer receipt (`descriptor.
 *     transferStatus()`), which is what fish exposes while it is executing a
 *     transfer and all sessions are paused.
 * Without one of those → NOT_OWNER.
 *
 * Snapshot (dsh.memory-snapshot v1):
 *   { schema, version, ownerId, entries:[{id, entry:{...record, provenance}}],
 *     assets:[], extensions:{ associativeMemory:{ format, providerId, exportedAt,
 *     policyVersion, schemaVersion, tableNames, tables:{am_*: rows},
 *     counts } } }
 * The full 16 canonical tables are in extensions.associativeMemory.tables (all
 * columns incl. unknown ones returned by SELECT *, all rows incl. tombstones).
 * This preserves id, provenance (fromQuestionId/evidenceIds/anchor/source),
 * scope, anchor, curiosity/touch, superseded chains, tombstone/fogotten state
 * and unknown snapshot / entry / extension fields across the round trip.
 *
 * Safety:
 *   - every mutating step is one Repository transaction; a failure leaves the
 *     journal phase unchanged and the source data intact (retry same tx);
 *   - stage validates schema/version/ownerId, the SHA-256 of the exact
 *     snapshot object fish hashed (JSON.stringify), and the content digest of
 *     its tables against the frozen source; a wrong snapshot is rejected;
 *   - removeSource re-verifies the source's current content digest before
 *     clearing it (if the source changed during the transfer → STALE, source
 *     retained);
 *   - activate restores from the staged snapshot inside one transaction,
 *     re-verifies the restored content digest, then marks complete;
 *   - forgotten rows keep their am_tombstone; the snapshot never clears a
 *     tombstone or restores a scrubbed body (the original forgotten row is
 *     already body-less in the source dump);
 *   - no self-switch: no descriptor mutation happens here.
 *   - rollback(transactionId) restores the verified backup snapshot (or just
 *     discards an unfinished staging when the source is still intact).
 *
 * API (createTransferService({repository, ownerId, providerId?, backupDirectory?,
 *        now?, newId?, policyVersion?, authorize?, transferStatus?})):
 *   freeze(input?)                       -> {ok, phase:'prepared', transactionId}
 *   exportSnapshot(input?)               -> snapshot (or {ok:false, code, detail})
 *   backup(snapshot, transactionId, ctx?)-> {ok, file, hash, count, phase}
 *   stage(snapshot, transactionId, ctx?) -> {ok, hash, count, phase}
 *   removeSource(snapshot, tx, ctx?)     -> {ok, phase:'source-removed', removed}
 *   activate(tx, ctx?)                   -> {ok, phase:'complete', ...}
 *   rollback(tx, ctx?)                   -> {ok, phase:'rolled-back', restored}
 *   status(ctx?)                         -> {ok, ...journal, frozen}
 *   isFrozen() / getJournal()
 *
 * The transactionId is the operation/idempotency key (fish's journal id):
 * repeating a completed step with the same transaction id + same snapshot
 * returns the same result (no duplicate step); a different transaction while
 * one is unfinished is STALE; same tx + different snapshot/hash is STALE.
 * `input`/`ctx` may carry {sessionId, context, transactionId} for the
 * Session-Gate authorized entry; fish's positional calls carry none and use
 * the owner-confirmed transfer receipt.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { DEFAULT_CONFIDENCE, POLICY_VERSION } from '../core/constants.mjs';
import { MemoryRuleError } from '../core/errors.mjs';
import { stableStringify } from '../core/idempotency.mjs';
import { toIsoTime } from '../core/time.mjs';

export const TRANSFER_PHASES = Object.freeze([
  'prepared',
  'backed-up',
  'staged',
  'source-removed',
  'activated',
  'complete',
]);

export const TRANSFER_STEPS = Object.freeze([
  'freeze',
  'exportSnapshot',
  'backup',
  'stage',
  'removeSource',
  'activate',
]);

export const TRANSFER_SNAPSHOT_SCHEMA = 'dsh.memory-snapshot';
export const TRANSFER_SNAPSHOT_VERSION = 1;
export const TRANSFER_FORMAT = 'associative-memory-transfer.v1';
export const TRANSFER_BACKUP_PREFIX = 'memory-transfer-';

const META_PREFIX = 'transfer.';
const JOURNAL_KEY = 'transfer.current';
const STAGE_PREFIX = 'transfer.stage.';
const CARRY_KEY = 'transfer.carry';
const OWNER_DESK = 'owner:desk';
const ASSOCIATIVE_MEMORY = 'associativeMemory';
const SNAPSHOT_TOP_KEYS = new Set(['schema', 'version', 'ownerId', 'entries', 'assets', 'extensions']);
const ASSOCIATIVE_MEMORY_EXT_KEYS = new Set([
  'format',
  'providerId',
  'ownerId',
  'exportedAt',
  'policyVersion',
  'schemaVersion',
  'tableNames',
  'tables',
  'counts',
]);
const KNOWN_CODES = new Set(['NOT_OWNER', 'NO_HER_WORDS', 'INVALID', 'BUDGET', 'STALE', 'UNAVAILABLE']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

/** The exact hash fish computes for a snapshot: sha256(JSON.stringify(v)). */
export function transferSnapshotHash(snapshot) {
  return sha256Text(JSON.stringify(snapshot));
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function failure(code, detail) {
  return detail === undefined ? { ok: false, code } : { ok: false, code, detail };
}

function toFailure(error) {
  const code = typeof error?.code === 'string' && KNOWN_CODES.has(error.code)
    ? error.code
    : 'UNAVAILABLE';
  return failure(code, errorMessage(error));
}

function quoteIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

function normalizeInput(input) {
  if (isPlainObject(input)) return input;
  if (typeof input === 'string' && input.length > 0) return { transactionId: input };
  return {};
}

function isSafeTransactionId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 80
    && /^[A-Za-z0-9._:-]+$/.test(value)
    && !value.includes('..');
}

function fileSafeTransactionId(value) {
  return String(value).replace(/[^A-Za-z0-9._-]/g, '_');
}

// ---------------------------------------------------------------------------
// canonical table dump / restore helpers (SQLite connection, sync)
// ---------------------------------------------------------------------------

function listCanonicalTables(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'am_%' ORDER BY name")
    .all()
    .map((row) => row.name);
}

function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_xinfo(${quoteIdent(table)})`).all();
}

function writableColumns(db, table) {
  return tableColumns(db, table)
    .filter((column) => column.hidden === 0)
    .map((column) => column.name);
}

/**
 * Full canonical dump. am_meta rows owned by this transfer service
 * (`transfer.*`) are excluded so the journal/stage/carry never leak into or
 * overwrite a snapshot. Unknown columns/tables are included verbatim via
 * SELECT *. Row order is deterministic (rowid).
 */
function dumpCanonicalTables(db) {
  const out = {};
  for (const table of listCanonicalTables(db)) {
    let rows = db.prepare(`SELECT * FROM ${quoteIdent(table)} ORDER BY rowid`).all();
    if (table === 'am_meta') {
      rows = rows.filter((row) => !(typeof row.key === 'string' && row.key.startsWith(META_PREFIX)));
    }
    out[table] = rows.map((row) => ({ ...row }));
  }
  return out;
}

/** Order-independent digest of canonical table contents (unknown columns included). */
function contentHashOfTables(tables) {
  const normalized = {};
  for (const name of Object.keys(tables).sort()) {
    normalized[name] = [...(tables[name] ?? [])]
      .map((row) => JSON.parse(stableStringify(row)))
      .sort((left, right) => {
        const a = stableStringify(left);
        const b = stableStringify(right);
        return a < b ? -1 : (a > b ? 1 : 0);
      });
  }
  return sha256Text(stableStringify(normalized));
}

// All 16 canonical tables (sorted) used for native-entry → model mapping.
const NATIVE_TABLE_NAMES = Object.freeze([
  'am_appraisal',
  'am_association_edge',
  'am_audit',
  'am_contradiction',
  'am_do_not_mention',
  'am_encounter',
  'am_evidence',
  'am_idempotency',
  'am_inquiry',
  'am_interest',
  'am_meta',
  'am_question',
  'am_record',
  'am_record_evidence',
  'am_tombstone',
  'am_touch',
]);
const NATIVE_FALLBACK_TIME = '1970-01-01T00:00:00.000Z';
const RECORD_DOMAINS = new Set(['shared', 'task', 'self', 'world']);
const RECORD_KINDS = new Set(['episodic', 'semantic', 'procedural', 'prospective']);

function isValidIso(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  try {
    return toIsoTime(value, 'time');
  } catch {
    return null;
  }
}

function clampUnit(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(1, value))
    : fallback;
}

function hasAssociativeMemoryTables(snapshot) {
  const fish = snapshot?.extensions?.[ASSOCIATIVE_MEMORY];
  return isPlainObject(fish) && isPlainObject(fish.tables);
}

/**
 * Map a generic dsh.memory-snapshot (fish native `memory-portable.js` shape:
 * entries[{id, entry:{content,title,...}}], no associativeMemory extension) onto our
 * canonical tables. This is the native→fish direction of the same transfer
 * protocol. Unknown native fields are kept in the snapshot extras carry.
 */
function nativeSnapshotToTables(snapshot) {
  const tables = {};
  for (const name of NATIVE_TABLE_NAMES) tables[name] = [];
  const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
  for (const item of entries) {
    if (!isPlainObject(item) || !isNonEmptyString(item.id)) {
      throw new MemoryRuleError('INVALID', 'native snapshot entries require a non-empty id');
    }
    const raw = isPlainObject(item.entry) ? item.entry : {};
    const content = typeof raw.content === 'string' && raw.content.trim().length > 0
      ? raw.content
      : (typeof raw.text === 'string' && raw.text.trim().length > 0
        ? raw.text
        : (typeof raw.title === 'string' && raw.title.trim().length > 0 ? raw.title : null));
    if (content === null) {
      throw new MemoryRuleError('INVALID', `native snapshot entry ${item.id} has no content/title`);
    }
    const created = isValidIso(raw.createdAt) ?? isValidIso(raw.occurredAt)
      ?? isValidIso(raw.updatedAt) ?? NATIVE_FALLBACK_TIME;
    const updated = isValidIso(raw.updatedAt) ?? created;
    const context = isPlainObject(raw.context) ? raw.context : {};
    const scope = isNonEmptyString(context.channelId) ? context.channelId : OWNER_DESK;
    tables.am_record.push({
      id: item.id,
      kind: RECORD_KINDS.has(raw.kind) ? raw.kind : 'episodic',
      entry: 'curiosity',
      domain: RECORD_DOMAINS.has(raw.domain) ? raw.domain : 'world',
      gist: content,
      her_words: content,
      anchor_kind: null,
      anchor_source_ref: null,
      owner_confirmed: 0,
      review_at: null,
      pinned: 0,
      paused: 0,
      sensitivity: 'none',
      from_question_id: null,
      confidence: clampUnit(raw.confidence, DEFAULT_CONFIDENCE),
      importance: clampUnit(raw.importance ?? raw.strength, 0.5),
      storage_strength: 0.5,
      retrieval_strength: 1.0,
      state: 'provisional',
      valid_from: created,
      valid_to: null,
      expires_at: null,
      supersedes: null,
      superseded_by: null,
      scope,
      proposition_id: null,
      curiosity_state: 'fresh',
      last_touched_at: updated,
      touch_count: 0,
      touch_kinds: '[]',
      downgraded_at: null,
      policy_version: POLICY_VERSION,
      created_at: created,
      learned_at: created,
      updated_at: updated,
    });
  }
  tables.am_meta.push({ key: 'schema_version', value: '1' });
  tables.am_meta.push({ key: 'policy_version', value: 'v1.1' });
  return tables;
}

function clearCanonicalTables(db, { keepTransferMeta = true } = {}) {
  const removed = {};
  for (const table of listCanonicalTables(db)) {
    let info;
    if (table === 'am_meta' && keepTransferMeta) {
      info = db.prepare("DELETE FROM am_meta WHERE key NOT LIKE 'transfer.%'").run();
    } else {
      info = db.prepare(`DELETE FROM ${quoteIdent(table)}`).run();
    }
    removed[table] = Number(info?.changes ?? 0);
  }
  return removed;
}

/**
 * Restore all rows from the snapshot's canonical tables. Existing rows must
 * already have been deleted. Foreign-key checking is deferred to commit, so
 * the insert order does not matter (the schema has self/cyclic references).
 * Columns the target schema does not know are skipped (they stay available in
 * the snapshot itself).
 */
function restoreCanonicalTables(db, snapshot) {
  const tables = snapshot?.extensions?.[ASSOCIATIVE_MEMORY]?.tables;
  if (!isPlainObject(tables)) {
    throw new MemoryRuleError('INVALID', 'snapshot.extensions.associativeMemory.tables is required');
  }
  const available = new Set(listCanonicalTables(db));
  const skippedTables = [];
  let inserted = 0;
  for (const [table, rows] of Object.entries(tables)) {
    if (!available.has(table)) {
      skippedTables.push(table);
      continue;
    }
    if (!Array.isArray(rows)) {
      throw new MemoryRuleError('INVALID', `snapshot table ${table} must be an array of rows`);
    }
    const allColumns = new Set(tableColumns(db, table).map((column) => column.name));
    const columns = new Set(writableColumns(db, table));
    // Preserve unknown columns even when the target schema does not have
    // them yet: add them (untyped) and insert the snapshot values. Generated
    // columns (e.g. learned_at) are already in allColumns and never inserted.
    const unknownColumns = new Set();
    for (const row of rows) {
      if (!isPlainObject(row)) continue;
      for (const key of Object.keys(row)) {
        if (!allColumns.has(key)) unknownColumns.add(key);
      }
    }
    for (const column of unknownColumns) {
      db.exec(`ALTER TABLE ${quoteIdent(table)} ADD COLUMN ${quoteIdent(column)}`);
      columns.add(column);
    }
    for (const row of rows) {
      if (!isPlainObject(row)) {
        throw new MemoryRuleError('INVALID', `snapshot table ${table} has a non-object row`);
      }
      const keys = Object.keys(row).filter((key) => columns.has(key));
      if (keys.length === 0) continue;
      // Never let a snapshot write this service's transfer-control meta rows.
      if (table === 'am_meta' && keys.includes('key') && String(row.key).startsWith(META_PREFIX)) continue;
      const sql = `INSERT INTO ${quoteIdent(table)} (${keys.map(quoteIdent).join(', ')})`
        + ` VALUES (${keys.map(() => '?').join(', ')})`;
      db.prepare(sql).run(...keys.map((key) => row[key]));
      inserted += 1;
    }
  }
  return { inserted, skippedTables };
}

// ---------------------------------------------------------------------------
// service
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   repository?: object,
 *   store?: object,
 *   ownerId?: string,
 *   providerId?: string,
 *   backupDirectory?: string,
 *   now?: unknown | (() => unknown),
 *   newId?: (prefix: string) => string,
 *   policyVersion?: string,
 *   authorize?: (request: object) => unknown,
 *   transferStatus?: () => unknown,
 * }} [options]
 */
export function createTransferService(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createTransferService requires an options object');
  const repository = options.repository ?? options.store;
  const required = [
    'getRawConnection',
    'transaction',
    'getMeta',
    'setMeta',
    'listMeta',
    'getRecord',
    'listRecordEvidence',
  ];
  if (
    !repository
    || typeof repository !== 'object'
    || required.some((name) => typeof repository[name] !== 'function')
  ) {
    throw new TypeError(`createTransferService: repository must expose ${required.join(', ')}`);
  }
  if (options.authorize !== undefined && typeof options.authorize !== 'function') {
    throw new TypeError('createTransferService: authorize must be a function');
  }
  if (options.transferStatus !== undefined && typeof options.transferStatus !== 'function') {
    throw new TypeError('createTransferService: transferStatus must be a function');
  }
  if (options.ownerId !== undefined && !isNonEmptyString(options.ownerId)) {
    throw new TypeError('createTransferService: ownerId must be a non-empty string');
  }
  const ownerId = options.ownerId ?? null;
  const providerId = isNonEmptyString(options.providerId) ? options.providerId : 'associative-memory-m1';
  const backupDirectory = isNonEmptyString(options.backupDirectory) ? options.backupDirectory : null;
  const policyVersion = options.policyVersion === undefined ? POLICY_VERSION : options.policyVersion;
  const idFactory = options.newId ?? ((prefix) => `${prefix}_${randomUUID()}`);
  // Transfer journals are scoped to (ownerId, providerId): two owner handles
  // sharing one Repository must not freeze / read / rollback each other.
  // `transfer.current` is kept as a last-written compatibility mirror; the
  // owner-scoped key is authoritative on read (with a matching-owner legacy
  // fallback for old rows).
  const ownerTag = encodeURIComponent(ownerId === null ? '' : String(ownerId));
  const journalKey = ownerId === null ? JOURNAL_KEY : `${JOURNAL_KEY}.${ownerTag}`;
  const carryKey = ownerId === null ? CARRY_KEY : `${CARRY_KEY}.${ownerTag}`;
  const stageKeyOf = (transactionId) => `${STAGE_PREFIX}${ownerTag}:${transactionId}`;

  function nextId(prefix) {
    const id = idFactory(prefix);
    if (!isNonEmptyString(id)) throw new MemoryRuleError('INVALID', `newId(${prefix}) returned an empty id`);
    return id;
  }

  function nowIso(explicit) {
    let value = explicit;
    if (value === undefined) value = typeof options.now === 'function' ? options.now() : options.now;
    if (value === undefined) value = new Date();
    return toIsoTime(value, 'now');
  }

  function db() {
    return repository.getRawConnection();
  }

  function receiptNow() {
    if (typeof options.transferStatus !== 'function') return null;
    try {
      const value = options.transferStatus();
      return isPlainObject(value) ? value : null;
    } catch {
      return null;
    }
  }

  function parseJournalRaw(raw) {
    if (raw === null || raw === undefined) return null;
    try {
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      throw new MemoryRuleError('UNAVAILABLE', 'transfer journal in am_meta is not valid JSON');
    }
  }

  function readJournal(tx = repository) {
    const own = parseJournalRaw(tx.getMeta(journalKey));
    if (own !== null) {
      if (ownerId === null || own.ownerId === ownerId) return own;
      return null;
    }
    if (journalKey !== JOURNAL_KEY) {
      const legacy = parseJournalRaw(tx.getMeta(JOURNAL_KEY));
      if (legacy !== null && legacy.ownerId === ownerId) return legacy;
    }
    return null;
  }

  /** Persist an owner-scoped journal and the last-written compatibility mirror. */
  function writeJournal(tx, journal) {
    const json = JSON.stringify(journal);
    tx.setMeta(journalKey, json);
    if (journalKey !== JOURNAL_KEY) tx.setMeta(JOURNAL_KEY, json);
  }

  /**
   * The fish journal is the global state machine; the source endpoint never
   * receives a final call after target.activate(). When the owner-confirmed
   * receipt for OUR transaction reaches `complete`, settle our local source
   * journal to `complete` too (so the source handle un-freezes and reports
   * the real phase). Called lazily from every read/mutate entry point.
   */
  function settleFromReceipt(journal) {
    if (!journal) return null;
    if (journal.phase === 'complete' || journal.phase === 'rolled-back') return journal;
    const receipt = receiptNow();
    const sameReceiptComplete = receipt
      && receipt.id === journal.transactionId
      && receipt.phase === 'complete'
      && (receipt.from === providerId || receipt.to === providerId);
    // fish may already have written the receipt for the NEXT transaction
    // before the source handle is touched again. A source journal left in
    // source-removed is complete at that point (fish only replaces a journal
    // after complete).
    const supersededByNextReceipt = journal.phase === 'source-removed'
      && pendingReceipt(receipt, null) !== null
      && receipt.id !== journal.transactionId;
    if (sameReceiptComplete || supersededByNextReceipt) {
      const now = nowIso();
      const settled = {
        ...journal,
        phase: 'complete',
        phases: [...new Set([...(journal.phases ?? []), 'activated', 'complete'])],
        updatedAt: now,
        completedAt: now,
        completedBy: sameReceiptComplete ? 'fish-receipt' : 'fish-receipt-next-transaction',
      };
      repository.transaction((tx) => writeJournal(tx, settled));
      return settled;
    }
    return journal;
  }

  function readJournalSynced() {
    return settleFromReceipt(readJournal());
  }

  function readStage(transactionId) {
    const raw = repository.getMeta(stageKeyOf(transactionId));
    if (raw === null || raw === undefined) return null;
    try {
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      throw new MemoryRuleError('UNAVAILABLE', 'staged transfer snapshot is not valid JSON');
    }
  }

  function readCarry() {
    const raw = repository.getMeta(carryKey);
    if (raw === null || raw === undefined) return null;
    try {
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // FM-02: target original state preservation / overwrite guard
  // -------------------------------------------------------------------------
  // A non-empty target must not be overwritten by default. When the owner
  // explicitly confirms (input.confirmOverwrite === true), the target's
  // pre-transfer canonical state is persisted SEPARATELY from the incoming
  // snapshot under a transfer.* am_meta key that activate() preserves, so a
  // restart can still restore the original target (rollback stays available).
  function targetOriginalKeyFor(transactionId) {
    return `${META_PREFIX}target-original.${ownerTag}:${transactionId}`;
  }

  function readTargetOriginal(transactionId) {
    const raw = repository.getMeta(targetOriginalKeyFor(transactionId));
    if (raw === null || raw === undefined) return null;
    try {
      const parsed = JSON.parse(raw);
      if (!isPlainObject(parsed) || !isPlainObject(parsed.snapshot)) return null;
      if (parsed.transactionId !== transactionId) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  /**
   * True when the canonical tables contain owner data. Fresh repositories
   * only carry the schema/policy markers in am_meta; index and maintenance
   * watermarks are derived bookkeeping, not user data.
   */
  function targetHasData(tables) {
    for (const [name, rows] of Object.entries(isPlainObject(tables) ? tables : {})) {
      if (!Array.isArray(rows)) continue;
      if (name === 'am_meta') {
        for (const row of rows) {
          const key = typeof row?.key === 'string' ? row.key : '';
          if (key === 'schema_version' || key === 'policy_version') continue;
          if (key.startsWith('index_') || key.startsWith('maintenance.')) continue;
          return true;
        }
        continue;
      }
      if (rows.length > 0) return true;
    }
    return false;
  }

  function explicitOverwriteConfirmation(ctx) {
    return ctx?.confirmOverwrite === true || ctx?.overwriteTarget === true;
  }

  function targetOverwriteRefusal(journal, ctx) {
    if (!journal || journal.role !== 'target') return null;
    if (journal.targetOverwriteConfirmed === true) return null;
    if (journal.targetWasEmpty === true) return null;
    if (explicitOverwriteConfirmation(ctx)) return null;
    const current = dumpCanonicalTables(db());
    if (!targetHasData(current)) return null;
    return failure(
      'STALE',
      'target memory is not empty; refusing to overwrite it without explicit confirmation (pass confirmOverwrite: true)',
    );
  }

  function targetOriginalRecord(transactionId, now) {
    const built = buildBaseSnapshot(now);
    const nonEmpty = targetHasData(built.tables);
    const snapshotHash = transferSnapshotHash(built.snapshot);
    const key = targetOriginalKeyFor(transactionId);
    return {
      nonEmpty,
      key,
      payload: {
        transactionId,
        at: now,
        hash: snapshotHash,
        contentHash: built.contentHash,
        count: built.snapshot.entries.length,
        snapshot: built.snapshot,
      },
      fields: {
        targetOriginalMetaKey: key,
        targetOriginalHash: snapshotHash,
        targetOriginalContentHash: built.contentHash,
        targetOriginalCount: built.snapshot.entries.length,
        targetWasEmpty: !nonEmpty,
      },
    };
  }

  // -------------------------------------------------------------------------
  // authorization: Session Gate (owner:desk) OR owner-confirmed fish receipt
  // -------------------------------------------------------------------------

  function receiptRoleConflict(receipt, method) {
    const roles = [];
    if (receipt.from === providerId) roles.push('source');
    if (receipt.to === providerId) roles.push('target');
    const sourceOnly = method === 'freeze' || method === 'exportSnapshot' || method === 'removeSource';
    const targetOnly = method === 'stage' || method === 'activate';
    const allowed = (!sourceOnly || roles.includes('source'))
      && (!targetOnly || roles.includes('target'));
    if (allowed) return null;
    return failure(
      'NOT_OWNER',
      `the owner-confirmed transfer receipt is for ${roles.join('+') || 'another provider'}, not for ${method}`,
    );
  }

  /** A pending owner-confirmed receipt that constrains the endpoint role. */
  function pendingReceipt(receipt, transactionId) {
    if (
      !receipt
      || !isNonEmptyString(receipt.id)
      || (receipt.from !== providerId && receipt.to !== providerId)
      || typeof receipt.phase !== 'string'
      || receipt.phase === 'complete'
      || !TRANSFER_PHASES.includes(receipt.phase)
    ) {
      return null;
    }
    if (transactionId !== undefined && transactionId !== null && receipt.id !== transactionId) {
      return null;
    }
    return receipt;
  }

  function authorizationOf(input, method, transactionId) {
    const req = isPlainObject(input) ? input : {};
    if (isNonEmptyString(req.sessionId)) {
      if (typeof options.authorize === 'function') {
        try {
          const verdict = options.authorize({
            sessionId: req.sessionId,
            context: req.context,
            channelId: req.channelId,
            method,
            transactionId,
          });
          if (isThenable(verdict)) {
            return failure('UNAVAILABLE', 'authorize must be synchronous');
          }
          if (verdict === true || (isPlainObject(verdict) && verdict.allowed === true)) {
            const roleReceipt = pendingReceipt(receiptNow(), transactionId);
            if (roleReceipt !== null) {
              const conflict = receiptRoleConflict(roleReceipt, method);
              if (conflict !== null) return conflict;
            }
            return { ok: true, via: 'session' };
          }
        } catch (error) {
          return failure('NOT_OWNER', `authorization failed: ${errorMessage(error)}`);
        }
      } else {
        const channelId = isPlainObject(req.context) ? req.context.channelId : req.channelId;
        if (channelId === OWNER_DESK) {
          const roleReceipt = pendingReceipt(receiptNow(), transactionId);
          if (roleReceipt !== null) {
            const conflict = receiptRoleConflict(roleReceipt, method);
            if (conflict !== null) return conflict;
          }
          return { ok: true, via: 'session' };
        }
      }
    }

    const receipt = receiptNow();
    if (
      receipt
      && isNonEmptyString(receipt.id)
      && (receipt.from === providerId || receipt.to === providerId)
      && typeof receipt.phase === 'string'
      && receipt.phase !== 'complete'
      && TRANSFER_PHASES.includes(receipt.phase)
    ) {
      if (transactionId !== undefined && transactionId !== null && receipt.id !== transactionId) {
        return failure(
          'STALE',
          `transactionId ${JSON.stringify(transactionId)} does not match the owner-confirmed transfer receipt ${JSON.stringify(receipt.id)}`,
        );
      }
      // Role endpoints: fish only freezes the SOURCE; the target never has a
      // freeze call. A source-only receipt must not authorise target steps
      // (and vice versa); `backup` is called on both endpoints.
      const conflict = receiptRoleConflict(receipt, method);
      if (conflict !== null) return conflict;
      const roles = [];
      if (receipt.from === providerId) roles.push('source');
      if (receipt.to === providerId) roles.push('target');
      return { ok: true, via: 'receipt', transactionId: receipt.id, roles };
    }
    return failure(
      'NOT_OWNER',
      'transfer requires an owner:desk Session-Gate authorization or a pending owner-confirmed transfer receipt for this provider',
    );
  }

  function rejectWithoutAuth(result) {
    return result && result.ok === false ? result : null;
  }

  // -------------------------------------------------------------------------
  // snapshot build / extras preservation
  // -------------------------------------------------------------------------

  function buildBaseSnapshot(nowIsoValue) {
    const tables = dumpCanonicalTables(db());
    const records = Array.isArray(tables.am_record) ? tables.am_record : [];
    const links = Array.isArray(tables.am_record_evidence) ? tables.am_record_evidence : [];
    const entries = records.map((row) => {
      let record = null;
      try {
        record = repository.getRecord(row.id);
      } catch {
        record = null;
      }
      const evidenceIds = links
        .filter((link) => link.record_id === row.id)
        .map((link) => link.evidence_id);
      const entry = record ? { ...record } : { ...row };
      entry.provenance = {
        recordId: row.id,
        fromQuestionId: record?.fromQuestionId ?? row.from_question_id ?? null,
        evidenceIds,
        anchorKind: record?.anchorKind ?? row.anchor_kind ?? null,
        anchorSourceRef: record?.anchorSourceRef ?? row.anchor_source_ref ?? null,
        ownerConfirmed: (record?.ownerConfirmed ?? row.owner_confirmed === 1) === true
          || row.owner_confirmed === 1,
        reviewAt: record?.reviewAt ?? row.review_at ?? null,
        scope: record?.scope ?? row.scope ?? null,
        policyVersion: record?.policyVersion ?? row.policy_version ?? null,
        state: record?.state ?? row.state ?? null,
        createdAt: record?.createdAt ?? row.created_at ?? null,
        learnedAt: record?.learnedAt ?? row.learned_at ?? null,
      };
      return { id: row.id, entry };
    });
    const counts = {};
    for (const [name, rows] of Object.entries(tables)) counts[name] = rows.length;
    const schemaVersion = (() => {
      const metaRow = (tables.am_meta ?? []).find((row) => row.key === 'schema_version');
      return metaRow ? metaRow.value : null;
    })();
    const snapshot = {
      schema: TRANSFER_SNAPSHOT_SCHEMA,
      version: TRANSFER_SNAPSHOT_VERSION,
      ownerId: ownerId ?? null,
      entries,
      assets: [],
      extensions: {
        [ASSOCIATIVE_MEMORY]: {
          format: TRANSFER_FORMAT,
          providerId,
          ownerId: ownerId ?? null,
          exportedAt: nowIsoValue,
          policyVersion,
          schemaVersion,
          tableNames: Object.keys(tables),
          tables,
          counts,
        },
      },
    };
    return { snapshot, tables, contentHash: contentHashOfTables(tables) };
  }

  function applyExtras(snapshot, carry) {
    if (!isPlainObject(carry)) return snapshot;
    for (const [key, value] of Object.entries(carry.topLevel ?? {})) {
      if (!(key in snapshot)) snapshot[key] = value;
    }
    for (const [key, value] of Object.entries(carry.extensions ?? {})) {
      if (key !== ASSOCIATIVE_MEMORY && !(key in snapshot.extensions)) snapshot.extensions[key] = value;
    }
    const associativeMemory = snapshot.extensions[ASSOCIATIVE_MEMORY];
    for (const [key, value] of Object.entries(carry.associativeMemory ?? {})) {
      if (!(key in associativeMemory)) associativeMemory[key] = value;
    }
    const byId = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
    for (const [id, extra] of Object.entries(carry.entries ?? {})) {
      const entry = byId.get(id);
      if (!entry || !isPlainObject(extra) || !isPlainObject(entry.entry)) continue;
      for (const [key, value] of Object.entries(extra)) {
        if (!(key in entry.entry)) entry.entry[key] = value;
      }
    }
    if (Array.isArray(carry.assets) && carry.assets.length > 0) snapshot.assets = carry.assets;
    return snapshot;
  }

  /** Extras present in `incoming` but absent from the freshly built base. */
  function collectExtras(baseSnapshot, incomingSnapshot) {
    const extras = { topLevel: {}, extensions: {}, associativeMemory: {}, entries: {} };
    for (const [key, value] of Object.entries(incomingSnapshot)) {
      if (!SNAPSHOT_TOP_KEYS.has(key)) extras.topLevel[key] = value;
    }
    for (const [key, value] of Object.entries(incomingSnapshot.extensions ?? {})) {
      if (key !== ASSOCIATIVE_MEMORY) extras.extensions[key] = value;
    }
    const baseFish = baseSnapshot.extensions[ASSOCIATIVE_MEMORY];
    const incomingFish = incomingSnapshot.extensions?.[ASSOCIATIVE_MEMORY] ?? {};
    for (const [key, value] of Object.entries(incomingFish)) {
      if (!ASSOCIATIVE_MEMORY_EXT_KEYS.has(key)) extras.associativeMemory[key] = value;
    }
    const baseById = new Map(baseSnapshot.entries.map((entry) => [entry.id, entry]));
    for (const incoming of incomingSnapshot.entries ?? []) {
      const base = baseById.get(incoming.id);
      if (!base || !isPlainObject(incoming.entry) || !isPlainObject(base.entry)) continue;
      const unknown = {};
      for (const [key, value] of Object.entries(incoming.entry)) {
        if (!(key in base.entry)) unknown[key] = value;
      }
      if (Object.keys(unknown).length > 0) extras.entries[incoming.id] = unknown;
    }
    if (Array.isArray(incomingSnapshot.assets) && incomingSnapshot.assets.length > 0) {
      extras.assets = incomingSnapshot.assets;
    }
    return extras;
  }

  function validateSnapshot(snapshot, { allowGeneric = false } = {}) {
    if (!isPlainObject(snapshot)) return 'snapshot must be an object';
    if (snapshot.schema !== TRANSFER_SNAPSHOT_SCHEMA) return 'snapshot.schema must be dsh.memory-snapshot';
    if (snapshot.version !== TRANSFER_SNAPSHOT_VERSION) return 'snapshot.version must be 1';
    if (!isNonEmptyString(snapshot.ownerId)) return 'snapshot.ownerId is required';
    if (ownerId !== null && snapshot.ownerId !== ownerId) return 'snapshot.ownerId does not match this provider owner';
    if (!Array.isArray(snapshot.entries)) return 'snapshot.entries must be an array';
    if (snapshot.assets !== undefined && !Array.isArray(snapshot.assets)) return 'snapshot.assets must be an array';
    if (snapshot.extensions !== undefined && !isPlainObject(snapshot.extensions)) {
      return 'snapshot.extensions must be an object';
    }
    const fish = snapshot.extensions?.[ASSOCIATIVE_MEMORY];
    const hasTables = isPlainObject(fish) && isPlainObject(fish.tables);
    if (!hasTables) {
      // Native fish snapshots (memory-portable.js) are generic entries-only
      // dsh.memory-snapshot v1 objects. Only a target-side admission (owner-
      // confirmed transfer receipt) may accept them; our own full snapshots
      // always carry the associativeMemory tables.
      if (fish !== undefined && fish !== null && !isPlainObject(fish)) {
        return 'snapshot.extensions.associativeMemory must be an object';
      }
      if (!allowGeneric) {
        return 'snapshot.extensions.associativeMemory.tables is required for a full-fidelity transfer';
      }
      if (!snapshot.entries.every((entry) => isPlainObject(entry) && isNonEmptyString(entry.id))) {
        return 'snapshot.entries[].id is required';
      }
      return null;
    }
    for (const [table, rows] of Object.entries(fish.tables)) {
      if (!Array.isArray(rows)) return `snapshot table ${table} must be an array`;
    }
    if (!snapshot.entries.every((entry) => isPlainObject(entry) && isNonEmptyString(entry.id))) {
      return 'snapshot.entries[].id is required';
    }
    return null;
  }

  function contentHashForSnapshot(snapshot) {
    if (hasAssociativeMemoryTables(snapshot)) return contentHashOfTables(snapshot.extensions[ASSOCIATIVE_MEMORY].tables);
    return contentHashOfTables(nativeSnapshotToTables(snapshot));
  }

  // -------------------------------------------------------------------------
  // freeze
  // -------------------------------------------------------------------------

  function freeze(input) {
    try {
      const req = normalizeInput(input);
      const existing = readJournalSynced();
      const receipt = receiptNow();
      const existingTerminal = !existing
        || existing.phase === 'complete'
        || existing.phase === 'rolled-back';
      let requested = isNonEmptyString(req.transactionId) ? req.transactionId : null;
      if (requested === null) {
        if (existing && !existingTerminal) requested = existing.transactionId;
        else if (receipt && isNonEmptyString(receipt.id)) requested = receipt.id;
        else if (existing) requested = existing.transactionId;
      }
      const auth = authorizationOf(req, 'freeze', requested ?? undefined);
      if (!auth.ok) return auth;
      const transactionId = requested ?? (auth.via === 'receipt' ? auth.transactionId : undefined);
      if (!isSafeTransactionId(transactionId)) {
        return failure('INVALID', 'freeze requires a safe transactionId (or an owner-confirmed transfer receipt)');
      }
      if (existing && !existingTerminal) {
        if (existing.transactionId !== transactionId) {
          return failure('STALE', `another transfer transaction ${existing.transactionId} is still in progress`);
        }
        return {
          ok: true,
          phase: existing.phase,
          transactionId,
          frozen: true,
          replayed: existing.phase === 'prepared',
        };
      }
      if (existing && existing.transactionId === transactionId && existing.phase === 'complete') {
        return failure('STALE', `transfer transaction ${transactionId} is already complete`);
      }
      const now = nowIso(req.now);
      repository.transaction((tx) => {
        const journal = {
          transactionId,
          phase: 'prepared',
          phases: ['prepared'],
          ownerId,
          providerId,
          startedAt: now,
          updatedAt: now,
          snapshotHash: null,
          contentHash: null,
          count: null,
          backupFile: null,
          backupSha256: null,
          role: 'source',
        };
        writeJournal(tx, journal);
      });
      return { ok: true, phase: 'prepared', transactionId, frozen: true, replayed: false };
    } catch (error) {
      return toFailure(error);
    }
  }

  // -------------------------------------------------------------------------
  // exportSnapshot
  // -------------------------------------------------------------------------

  function exportSnapshot(input) {
    try {
      const req = normalizeInput(input);
      const journal = readJournalSynced();
      if (!journal) return failure('STALE', 'transfer has not been frozen');
      const auth = authorizationOf(req, 'exportSnapshot', journal.transactionId);
      if (!auth.ok) return auth;
      if (req.transactionId !== undefined && req.transactionId !== journal.transactionId) {
        return failure('STALE', 'transactionId does not match the frozen transfer');
      }
      if (journal.phase === 'backed-up') {
        // fish persists its journal only after BOTH source.backup and
        // target.backup succeed. If target.backup fails, a retry starts again
        // at source.freeze() → source.exportSnapshot() while this source
        // journal is already backed-up. Export must be retryable/idempotent:
        // hand back the exact snapshot source.backup froze.
        if (!journal.backupFile) {
          return failure('UNAVAILABLE', 'verified source backup is missing; exportSnapshot retry blocked');
        }
        try {
          const saved = JSON.parse(readFileSync(journal.backupFile, 'utf8'));
          if (
            saved?.hash !== journal.snapshotHash
            || transferSnapshotHash(saved.snapshot) !== journal.snapshotHash
          ) {
            return failure('UNAVAILABLE', 'source backup is missing or corrupt; exportSnapshot retry blocked');
          }
          return saved.snapshot;
        } catch (error) {
          return failure('UNAVAILABLE', `source backup is missing or corrupt; exportSnapshot retry blocked (${errorMessage(error)})`);
        }
      }
      if (journal.phase !== 'prepared') {
        return failure('STALE', `exportSnapshot is only valid while prepared (phase=${journal.phase})`);
      }
      const now = nowIso(req.now);
      const built = buildBaseSnapshot(now);
      const snapshot = applyExtras(built.snapshot, readCarry());
      if (ownerId !== null && snapshot.ownerId !== ownerId) snapshot.ownerId = ownerId;
      const snapshotHash = transferSnapshotHash(snapshot);
      repository.transaction((tx) => {
        const fresh = readJournal(tx) ?? journal;
        fresh.snapshotHash = snapshotHash;
        fresh.contentHash = built.contentHash;
        fresh.count = snapshot.entries.length;
        fresh.exportedAt = now;
        fresh.updatedAt = now;
        writeJournal(tx, fresh);
      });
      return snapshot;
    } catch (error) {
      return toFailure(error);
    }
  }

  // -------------------------------------------------------------------------
  // backup
  // -------------------------------------------------------------------------

  function adoptTargetJournal(snapshot, txId, ctx) {
    const now = nowIso(ctx.now);
    const original = targetOriginalRecord(txId, now);
    const confirmed = explicitOverwriteConfirmation(ctx);
    if (original.nonEmpty && !confirmed) {
      return {
        failure: failure(
          'STALE',
          'target memory is not empty; refusing to overwrite it without explicit confirmation (pass confirmOverwrite: true)',
        ),
      };
    }
    const journal = {
      transactionId: txId,
      phase: 'prepared',
      phases: ['prepared'],
      role: 'target',
      ownerId,
      providerId,
      startedAt: now,
      updatedAt: now,
      snapshotHash: transferSnapshotHash(snapshot),
      contentHash: contentHashForSnapshot(snapshot),
      count: snapshot.entries.length,
      backupFile: null,
      backupSha256: null,
      sourceFormat: hasAssociativeMemoryTables(snapshot) ? 'associative-memory' : 'native-snapshot',
      ...original.fields,
      targetOverwriteConfirmed: confirmed,
    };
    repository.transaction((tx) => {
      tx.setMeta(original.key, JSON.stringify(original.payload));
      writeJournal(tx, journal);
    });
    return { journal };
  }

  function backup(snapshot, transactionId, input) {
    try {
      const ctx = isPlainObject(input) ? input : {};
      let journal = readJournalSynced();
      let txId = isNonEmptyString(transactionId) ? transactionId : (journal?.transactionId ?? null);
      if (
        journal
        && (journal.phase === 'complete' || journal.phase === 'rolled-back')
        && isNonEmptyString(txId)
        && txId !== journal.transactionId
      ) {
        // A previous terminal journal must not block a fresh transfer into
        // the same endpoint (fish's next receipt has a new transaction id).
        journal = null;
      }
      if (!journal) {
        // fish never calls target.freeze(): a TARGET endpoint adopts the
        // owner-confirmed transfer receipt + the incoming snapshot directly.
        if (!isNonEmptyString(txId)) return failure('STALE', 'transfer has not been frozen');
        const adoptAuth = authorizationOf({ ...ctx, transactionId: ctx.transactionId ?? txId }, 'backup', txId);
        if (!adoptAuth.ok) return adoptAuth;
        if (adoptAuth.via === 'receipt' && !(adoptAuth.roles ?? []).includes('target')) {
          return failure('STALE', 'source transfer has not been frozen by this handle');
        }
        const adoptInvalid = validateSnapshot(snapshot, { allowGeneric: true });
        if (adoptInvalid !== null) return failure('INVALID', adoptInvalid);
        const adopted = adoptTargetJournal(snapshot, txId, ctx);
        if (adopted.failure) return adopted.failure;
        journal = adopted.journal;
      } else {
        if (!isNonEmptyString(txId)) txId = journal.transactionId;
        const auth = authorizationOf({ ...ctx, transactionId: ctx.transactionId ?? txId }, 'backup', txId);
        if (!auth.ok) return auth;
        if (txId !== journal.transactionId) return failure('STALE', 'transactionId does not match the frozen transfer');
      }
      const overwriteRefusal = targetOverwriteRefusal(journal, ctx);
      if (overwriteRefusal !== null) return overwriteRefusal;

      const invalid = validateSnapshot(snapshot, { allowGeneric: journal.role === 'target' });
      if (invalid !== null) return failure('INVALID', invalid);
      const snapshotHash = transferSnapshotHash(snapshot);
      if (journal.role !== 'target' && journal.snapshotHash === null) {
        return failure('STALE', 'exportSnapshot must run before backup for this transaction');
      }
      if (journal.snapshotHash !== null && journal.snapshotHash !== snapshotHash) {
        return failure('STALE', 'snapshot hash does not match the frozen export');
      }
      const incomingContent = contentHashForSnapshot(snapshot);
      if (journal.phase === 'prepared') {
        if (journal.contentHash !== null && journal.contentHash !== incomingContent) {
          return failure('STALE', 'snapshot content does not match the frozen source');
        }
      } else if (journal.snapshotHash !== snapshotHash) {
        return failure('STALE', 'backup retry used a different snapshot');
      }

      if (journal.phase !== 'prepared') {
        // idempotent retry after backed-up; verify the file is still there.
        let savedHash = null;
        if (journal.backupFile && existsSync(journal.backupFile)) {
          try {
            const saved = JSON.parse(readFileSync(journal.backupFile, 'utf8'));
            savedHash = saved?.hash ?? null;
          } catch {
            // fall through to STALE below
          }
        } else if (journal.backupMetaKey) {
          try {
            const saved = JSON.parse(repository.getMeta(journal.backupMetaKey) ?? 'null');
            savedHash = saved?.hash ?? null;
          } catch {
            savedHash = null;
          }
        }
        if (savedHash === snapshotHash) {
          return {
            ok: true,
            file: journal.backupFile ?? null,
            hash: snapshotHash,
            count: snapshot.entries.length,
            phase: journal.phase,
            replayed: true,
          };
        }
        return failure('STALE', `backup is not valid at phase ${journal.phase}`);
      }

      const now = nowIso(ctx.now);
      let file = null;
      let backupMetaKey = null;
      let fileHash = null;
      if (backupDirectory === null) {
        // fish native→provider: the target's backup result is not the
        // journal.backup path (source.backup's file is), so a target without
        // a configured directory can still keep its verified copy in am_meta.
        if (journal.role !== 'target') {
          return failure('UNAVAILABLE', 'transfer backupDirectory is not configured');
        }
        backupMetaKey = `${META_PREFIX}backup.${ownerTag}:${txId}`;
        const payload = JSON.stringify({
          transactionId: txId,
          at: now,
          hash: snapshotHash,
          count: snapshot.entries.length,
          snapshot,
        });
        fileHash = sha256Text(payload);
        repository.setMeta(backupMetaKey, payload);
        const readBack = JSON.parse(repository.getMeta(backupMetaKey) ?? 'null');
        if (readBack?.hash !== snapshotHash || transferSnapshotHash(readBack.snapshot) !== snapshotHash) {
          return failure('UNAVAILABLE', 'memory transfer backup verification failed');
        }
      } else {
        mkdirSync(backupDirectory, { recursive: true });
        file = path.join(
          backupDirectory,
          `${TRANSFER_BACKUP_PREFIX}${fileSafeTransactionId(txId)}.json`,
        );
        const payload = JSON.stringify({
          transactionId: txId,
          at: now,
          hash: snapshotHash,
          count: snapshot.entries.length,
          snapshot,
        });
        fileHash = sha256Text(payload);
        const temporary = `${file}.tmp`;
        writeFileSync(temporary, payload, 'utf8');
        renameSync(temporary, file);
        const readBack = JSON.parse(readFileSync(file, 'utf8'));
        if (readBack?.hash !== snapshotHash || transferSnapshotHash(readBack.snapshot) !== snapshotHash) {
          return failure('UNAVAILABLE', 'memory transfer backup verification failed');
        }
      }
      repository.transaction((tx) => {
        const fresh = readJournal(tx) ?? journal;
        fresh.phase = 'backed-up';
        fresh.phases = [...new Set([...(fresh.phases ?? ['prepared']), 'backed-up'])];
        fresh.snapshotHash = snapshotHash;
        fresh.contentHash = journal.contentHash ?? incomingContent;
        fresh.count = snapshot.entries.length;
        fresh.backupFile = file;
        fresh.backupMetaKey = backupMetaKey;
        fresh.backupSha256 = fileHash;
        fresh.updatedAt = now;
        writeJournal(tx, fresh);
      });
      return {
        ok: true,
        file,
        hash: snapshotHash,
        count: snapshot.entries.length,
        phase: 'backed-up',
        replayed: false,
      };
    } catch (error) {
      return toFailure(error);
    }
  }

  // -------------------------------------------------------------------------
  // stage
  // -------------------------------------------------------------------------

  function stage(snapshot, transactionId, input) {
    try {
      const ctx = isPlainObject(input) ? input : {};
      let journal = readJournalSynced();
      let txId = isNonEmptyString(transactionId) ? transactionId : (journal?.transactionId ?? null);
      if (
        journal
        && (journal.phase === 'complete' || journal.phase === 'rolled-back')
        && isNonEmptyString(txId)
        && txId !== journal.transactionId
      ) {
        journal = null;
      }
      if (!journal) {
        if (!isNonEmptyString(txId)) return failure('STALE', 'transfer has not been frozen');
        const adoptAuth = authorizationOf({ ...ctx, transactionId: ctx.transactionId ?? txId }, 'stage', txId);
        if (!adoptAuth.ok) return adoptAuth;
        if (adoptAuth.via === 'receipt' && !(adoptAuth.roles ?? []).includes('target')) {
          return failure('STALE', 'source transfer has not been frozen by this handle');
        }
        const adoptInvalid = validateSnapshot(snapshot, { allowGeneric: true });
        if (adoptInvalid !== null) return failure('INVALID', adoptInvalid);
        const adopted = adoptTargetJournal(snapshot, txId, ctx);
        if (adopted.failure) return adopted.failure;
        journal = adopted.journal;
      } else {
        if (!isNonEmptyString(txId)) txId = journal.transactionId;
        const auth = authorizationOf({ ...ctx, transactionId: ctx.transactionId ?? txId }, 'stage', txId);
        if (!auth.ok) return auth;
        if (txId !== journal.transactionId) return failure('STALE', 'transactionId does not match the frozen transfer');
      }
      const overwriteRefusal = targetOverwriteRefusal(journal, ctx);
      if (overwriteRefusal !== null) return overwriteRefusal;

      const invalid = validateSnapshot(snapshot, { allowGeneric: journal.role === 'target' });
      if (invalid !== null) return failure('INVALID', invalid);
      const snapshotHash = transferSnapshotHash(snapshot);
      if (journal.snapshotHash === null || journal.snapshotHash !== snapshotHash) {
        return failure('STALE', 'snapshot hash does not match the frozen export');
      }
      if (contentHashForSnapshot(snapshot) !== journal.contentHash) {
        return failure('STALE', 'snapshot content does not match the frozen source');
      }
      if (snapshot.entries.length !== journal.count) {
        return failure('STALE', 'snapshot entry count does not match the frozen export');
      }

      if (journal.phase !== 'prepared' && journal.phase !== 'backed-up') {
        if (journal.phase === 'staged' || journal.phase === 'source-removed') {
          const staged = readStage(txId);
          if (staged && transferSnapshotHash(staged) === snapshotHash) {
            return {
              ok: true,
              hash: snapshotHash,
              count: snapshot.entries.length,
              phase: journal.phase,
              replayed: true,
            };
          }
        }
        return failure('STALE', `stage is not valid at phase ${journal.phase}`);
      }
      if (journal.phase === 'prepared') {
        // A target may be admitted directly by stage (fish calls target.backup
        // first in practice; this keeps a retry after a crashed/absent local
        // target journal adoptable). A source journal still needs its export
        // and backup first.
        if (journal.role !== 'target') return failure('STALE', 'backup must succeed before stage');
      }
      if (journal.backupFile) {
        try {
          const saved = JSON.parse(readFileSync(journal.backupFile, 'utf8'));
          if (saved?.hash !== snapshotHash || transferSnapshotHash(saved.snapshot) !== snapshotHash) {
            return failure('UNAVAILABLE', 'memory transfer backup is missing or corrupt; stage blocked');
          }
        } catch (error) {
          return failure('UNAVAILABLE', `memory transfer backup is missing or corrupt; stage blocked (${errorMessage(error)})`);
        }
      }
      const now = nowIso(ctx.now);
      repository.transaction((tx) => {
        tx.setMeta(stageKeyOf(txId), JSON.stringify(snapshot));
        const fresh = readJournal(tx) ?? journal;
        fresh.phase = 'staged';
        fresh.phases = [...new Set([...(fresh.phases ?? []), 'staged'])];
        fresh.updatedAt = now;
        writeJournal(tx, fresh);
      });
      return {
        ok: true,
        hash: snapshotHash,
        count: snapshot.entries.length,
        phase: 'staged',
        replayed: false,
      };
    } catch (error) {
      return toFailure(error);
    }
  }

  // -------------------------------------------------------------------------
  // removeSource
  // -------------------------------------------------------------------------

  function removeSource(snapshot, transactionId, input) {
    try {
      const ctx = isPlainObject(input) ? input : {};
      const journal = readJournalSynced();
      if (!journal) return failure('STALE', 'transfer has not been frozen');
      const txId = isNonEmptyString(transactionId) ? transactionId : journal.transactionId;
      const auth = authorizationOf({ ...ctx, transactionId: ctx.transactionId ?? txId }, 'removeSource', txId);
      if (!auth.ok) return auth;
      if (txId !== journal.transactionId) return failure('STALE', 'transactionId does not match the frozen transfer');

      const invalid = validateSnapshot(snapshot);
      if (invalid !== null) return failure('INVALID', invalid);
      if (transferSnapshotHash(snapshot) !== journal.snapshotHash) {
        return failure('STALE', 'snapshot hash does not match the frozen export');
      }

      if (journal.phase === 'source-removed') {
        return { ok: true, phase: 'source-removed', transactionId: txId, replayed: true };
      }
      // In fish's two-endpoint transaction the target does the staging; the
      // source journal only saw freeze→export→backup, so its next phase is
      // `backed-up` (a same-handle local flow may have reached `staged`).
      if (journal.phase !== 'staged' && journal.phase !== 'backed-up') {
        return failure('STALE', `removeSource is not valid at phase ${journal.phase}`);
      }
      const current = dumpCanonicalTables(db());
      if (contentHashOfTables(current) !== journal.contentHash) {
        return failure('STALE', 'source memory changed during transfer; source retained');
      }
      const now = nowIso(ctx.now);
      let removed = {};
      repository.transaction((tx) => {
        const conn = tx.getRawConnection();
        conn.exec('PRAGMA defer_foreign_keys = ON');
        removed = clearCanonicalTables(conn, { keepTransferMeta: true });
        const fresh = readJournal(tx) ?? journal;
        fresh.phase = 'source-removed';
        fresh.phases = [...new Set([...(fresh.phases ?? []), 'source-removed'])];
        fresh.removedAt = now;
        fresh.updatedAt = now;
        writeJournal(tx, fresh);
      });
      // The raw transfer stage snapshot (not source data) is kept in am_meta.
      return { ok: true, phase: 'source-removed', transactionId: txId, removed, replayed: false };
    } catch (error) {
      return toFailure(error);
    }
  }

  // -------------------------------------------------------------------------
  // activate
  // -------------------------------------------------------------------------

  function restoreFromSnapshot(snapshot, journal, now, { complete, expectedContentHash = journal.contentHash }) {
    let restored = null;
    const restorableSnapshot = hasAssociativeMemoryTables(snapshot)
      ? snapshot
      : {
        ...snapshot,
        extensions: {
          ...(isPlainObject(snapshot.extensions) ? snapshot.extensions : {}),
          [ASSOCIATIVE_MEMORY]: { tables: nativeSnapshotToTables(snapshot) },
        },
      };
    repository.transaction((tx) => {
      const conn = tx.getRawConnection();
      conn.exec('PRAGMA defer_foreign_keys = ON');
      // FM-02: keep this endpoint's own transfer.* control rows (journal,
      // incoming backup, target-original snapshot). The incoming snapshot's
      // transfer.* rows are skipped by restoreCanonicalTables, so the target's
      // recovery material survives activation (and a later restart).
      clearCanonicalTables(conn, { keepTransferMeta: true });
      restored = restoreCanonicalTables(conn, restorableSnapshot);
      const restoredContent = contentHashOfTables(dumpCanonicalTables(conn));
      if (restoredContent !== expectedContentHash) {
        throw new MemoryRuleError('STALE', 'restored content digest does not match the frozen snapshot');
      }
      const restoredSnapshot = buildBaseSnapshot(now);
      const carry = collectExtras(restoredSnapshot.snapshot, snapshot);
      const hasExtras = Object.keys(carry.topLevel).length > 0
        || Object.keys(carry.extensions).length > 0
        || Object.keys(carry.associativeMemory).length > 0
        || Object.keys(carry.entries).length > 0
        || Object.keys(carry).includes('assets');
      if (hasExtras) tx.setMeta(carryKey, JSON.stringify(carry));
      if (!hasExtras) {
        const conn2 = tx.getRawConnection();
        conn2.prepare('DELETE FROM am_meta WHERE key = ?').run(carryKey);
      }
      const fresh = { ...journal, updatedAt: now };
      if (complete) {
        fresh.phase = 'complete';
        fresh.phases = [...new Set([...(fresh.phases ?? []), 'activated', 'complete'])];
        fresh.activatedAt = now;
        fresh.completedAt = now;
        fresh.completedBy = 'activate';
      } else {
        fresh.phase = 'rolled-back';
        fresh.phases = [...new Set([...(fresh.phases ?? []), 'rolled-back'])];
        fresh.rolledBackAt = now;
      }
      writeJournal(tx, fresh);
      const conn3 = tx.getRawConnection();
      conn3.prepare('DELETE FROM am_meta WHERE key = ?').run(stageKeyOf(journal.transactionId));
    });
    return restored;
  }

  function activate(transactionId, input) {
    try {
      const ctx = isPlainObject(input) ? input : {};
      const journal = readJournalSynced();
      if (!journal) return failure('STALE', 'transfer has not been frozen');
      const txId = isNonEmptyString(transactionId) ? transactionId : journal.transactionId;
      const auth = authorizationOf({ ...ctx, transactionId: ctx.transactionId ?? txId }, 'activate', txId);
      if (!auth.ok) return auth;
      if (txId !== journal.transactionId) return failure('STALE', 'transactionId does not match the frozen transfer');

      if (journal.phase === 'complete') {
        return {
          ok: true,
          phase: 'complete',
          transactionId: txId,
          hash: journal.snapshotHash,
          count: journal.count,
          replayed: true,
        };
      }
      // In fish's two-endpoint sequence the source's removeSource happens on
      // the other endpoint, so a target journal is still `staged` here.
      const targetCanActivate = journal.role === 'target' && journal.phase === 'staged';
      if (journal.phase !== 'source-removed' && !targetCanActivate) {
        return failure('STALE', `activate is not valid at phase ${journal.phase}`);
      }
      if (journal.role === 'target') {
        const overwriteRefusal = targetOverwriteRefusal(journal, ctx);
        if (overwriteRefusal !== null) return overwriteRefusal;
        // Never destroy the target without a verified copy of its original
        // state on disk; otherwise rollback would be UNAVAILABLE after
        // activation (the FM-02 failure mode).
        const original = readTargetOriginal(txId);
        if (
          !original
          || typeof journal.targetOriginalHash !== 'string'
          || original.hash !== journal.targetOriginalHash
          || transferSnapshotHash(original.snapshot) !== journal.targetOriginalHash
          || contentHashForSnapshot(original.snapshot) !== journal.targetOriginalContentHash
        ) {
          return failure('UNAVAILABLE', 'target original snapshot is missing or corrupt; activation blocked');
        }
      }
      const snapshot = readStage(txId);
      if (!snapshot) return failure('UNAVAILABLE', 'staged transfer snapshot is missing');
      const invalid = validateSnapshot(snapshot, { allowGeneric: journal.role === 'target' });
      if (invalid !== null) return failure('INVALID', invalid);
      if (transferSnapshotHash(snapshot) !== journal.snapshotHash) {
        return failure('STALE', 'staged snapshot hash does not match the frozen export');
      }
      const now = nowIso(ctx.now);
      const restored = restoreFromSnapshot(snapshot, journal, now, { complete: true });
      return {
        ok: true,
        phase: 'complete',
        transactionId: txId,
        hash: journal.snapshotHash,
        count: journal.count,
        restored,
        replayed: false,
      };
    } catch (error) {
      return toFailure(error);
    }
  }

  // -------------------------------------------------------------------------
  // rollback: restore the verified backup (or discard an unfinished stage)
  // -------------------------------------------------------------------------

  function rollback(transactionId, input) {
    try {
      const ctx = isPlainObject(input) ? input : {};
      const journal = readJournalSynced();
      if (!journal) return failure('STALE', 'there is no transfer to roll back');
      const txId = isNonEmptyString(transactionId) ? transactionId : journal.transactionId;
      const auth = authorizationOf({ ...ctx, transactionId: ctx.transactionId ?? txId }, 'rollback', txId);
      if (!auth.ok) return auth;
      if (txId !== journal.transactionId) return failure('STALE', 'transactionId does not match the frozen transfer');
      if (journal.phase === 'rolled-back') {
        return { ok: true, phase: 'rolled-back', transactionId: txId, restored: false, replayed: true };
      }
      const now = nowIso(ctx.now);
      if (journal.phase === 'prepared' || journal.phase === 'backed-up' || journal.phase === 'staged') {
        repository.transaction((tx) => {
          const fresh = readJournal(tx) ?? journal;
          fresh.phase = 'rolled-back';
          fresh.phases = [...new Set([...(fresh.phases ?? []), 'rolled-back'])];
          fresh.rolledBackAt = now;
          fresh.updatedAt = now;
          writeJournal(tx, fresh);
          const conn = tx.getRawConnection();
          conn.prepare('DELETE FROM am_meta WHERE key = ?').run(stageKeyOf(txId));
        });
        return { ok: true, phase: 'rolled-back', transactionId: txId, restored: false, replayed: false };
      }
      // source-removed / activated / complete: restore the verified backup.
      if (journal.role === 'target') {
        // A target's own pre-transfer state is the only meaningful rollback
        // after activation; restoring the incoming snapshot would just
        // re-apply the migration. This copy is persisted separately before
        // activation and survives restart (transfer.* is kept by activate).
        const original = readTargetOriginal(txId);
        if (!original) {
          return failure('UNAVAILABLE', 'target original snapshot is missing; rollback blocked');
        }
        if (
          (typeof journal.targetOriginalHash === 'string' && original.hash !== journal.targetOriginalHash)
          || transferSnapshotHash(original.snapshot) !== original.hash
          || contentHashForSnapshot(original.snapshot) !== original.contentHash
        ) {
          return failure('STALE', 'target original snapshot hash does not match the transfer journal');
        }
        const restored = restoreFromSnapshot(original.snapshot, journal, now, {
          complete: false,
          expectedContentHash: original.contentHash,
        });
        return { ok: true, phase: 'rolled-back', transactionId: txId, restored, replayed: false };
      }
      let snapshot = readStage(txId);
      if (!snapshot && journal.backupFile) {
        try {
          const saved = JSON.parse(readFileSync(journal.backupFile, 'utf8'));
          if (saved?.hash === journal.snapshotHash && transferSnapshotHash(saved.snapshot) === journal.snapshotHash) {
            snapshot = saved.snapshot;
          }
        } catch {
          snapshot = null;
        }
      }
      if (!snapshot && journal.backupMetaKey) {
        try {
          const saved = JSON.parse(repository.getMeta(journal.backupMetaKey) ?? 'null');
          if (saved?.hash === journal.snapshotHash && transferSnapshotHash(saved.snapshot) === journal.snapshotHash) {
            snapshot = saved.snapshot;
          }
        } catch {
          snapshot = null;
        }
      }
      if (!snapshot) return failure('UNAVAILABLE', 'verified backup snapshot is missing; rollback blocked');
      if (transferSnapshotHash(snapshot) !== journal.snapshotHash) {
        return failure('STALE', 'backup snapshot hash does not match the transfer journal');
      }
      const restored = restoreFromSnapshot(snapshot, journal, now, { complete: false });
      return { ok: true, phase: 'rolled-back', transactionId: txId, restored, replayed: false };
    } catch (error) {
      return toFailure(error);
    }
  }

  // -------------------------------------------------------------------------
  // status
  // -------------------------------------------------------------------------

  function status(input) {
    try {
      const ctx = isPlainObject(input) ? input : {};
      const journal = readJournalSynced();
      // Authorization comes before the empty-status fast path: a released or
      // unbound caller must not learn even that there is no transfer journal.
      // With a journal, keep the existing transaction-bound receipt check.
      const auth = authorizationOf(ctx, 'status', journal ? journal.transactionId : undefined);
      if (!auth.ok) return auth;
      if (!journal) return { ok: true, phase: null, frozen: false, journal: null };
      return {
        ok: true,
        phase: journal.phase,
        frozen: !['complete', 'rolled-back'].includes(journal.phase),
        journal: { ...journal },
      };
    } catch (error) {
      return toFailure(error);
    }
  }

  function isFrozen() {
    const journal = readJournalSynced();
    return Boolean(journal && !['complete', 'rolled-back'].includes(journal.phase));
  }

  return Object.freeze({
    freeze,
    exportSnapshot,
    backup,
    stage,
    removeSource,
    activate,
    rollback,
    status,
    getJournal: () => {
      const journal = readJournalSynced();
      return journal ? { ...journal } : null;
    },
    isFrozen,
    transferSnapshotHash,
    snapshotHash: transferSnapshotHash,
    phases: TRANSFER_PHASES,
    steps: TRANSFER_STEPS,
    providerId,
    ownerId,
    policyVersion,
  });
}

/** Design test helper: the six owner-confirmed phase names, in order. */
export function isValidTransferPhase(phase) {
  return typeof phase === 'string' && TRANSFER_PHASES.includes(phase);
}
