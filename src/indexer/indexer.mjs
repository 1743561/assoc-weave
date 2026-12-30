/**
 * M15-03 — Indexer / rebuild / optional embedding (local, owner:desk layer).
 *
 * The canonical fm_* tables are the only source of truth. This module owns one
 * derived, always-rebuildable FTS5 table:
 *
 *   record_index_fts(record_id UNINDEXED, gist, her_words, grams)
 *
 * and a handful of observability counters in fm_meta. It never writes a
 * canonical memory row; the only canonical-table write is a minimal
 * fm_audit `index_failed` row (hash/enum only) on a failed attempt. It never
 * creates a timer, never talks to a network service and never adds a
 * dependency. `record_index_fts` deliberately does not start with
 * `fm_` so the 16 canonical fm_* tables stay exactly 16. FTS5 shadow tables
 * (record_index_fts_data / _idx / _content / _docsize / _config) are SQLite's
 * own and are also derived.
 *
 * API
 *   createIndexer({ repository, db?, now? }) ->
 *     { catchUp(request?), syncPending(request?), rebuild(request?),
 *       search(cue, opts?), getStatus(), metrics(),
 *       detectVectorSupport() }
 *
 *   `db` is only needed until Repository exposes its connection accessor
 *   (`repository.getRawConnection()`); when present that accessor is used
 *   automatically. `request` may be `{ now }` or a bare Time.
 *
 * Sync semantics
 *   catchUp()/syncPending() diff every canonical fm_record row against the
 *   FTS table and only touch FTS rows whose text/eligibility changed. Rows are
 *   eligible when they have no fm_tombstone and state is active/provisional.
 *   State changes away from those two states, tombstones and orphan FTS rows
 *   remove the index row. This is deliberately a full reconciliation instead
 *   of a rowid/clock high-water algorithm: a stale `updatedAt` or a clock that
 *   moves backwards can never make an update invisible. Deleted rows, updates
 *   that happened before this indexer instance existed and a crash between
 *   the canonical commit and the index write are all repaired by the next
 *   catchUp() after restart.
 *
 *   catchUp()/rebuild() are atomic (one Repository transaction): the FTS rows
 *   and the fm_meta watermark/retry/lag counters change together. If indexing
 *   fails (constraint, corrupt FTS table, disk, ...) the transaction rolls
 *   back, the canonical rows already committed by the caller are untouched,
 *   `index_retry` is incremented, `index_last_error` is recorded (plus a
 *   minimal fm_audit `index_failed` row), and the next call retries the same
 *   diff. rebuild() drops and recreates the FTS table from canonical, so a
 *   dropped or damaged FTS table can always be rebuilt.
 *
 * fm_meta keys (all values are strings, like every fm_meta value)
 *   index_watermark                 last successful reconciliation time (ISO)
 *   index_watermark_revision        successful reconciliation counter
 *   index_watermark_records         canonical fm_record rows scanned
 *   index_watermark_max_rowid       max(fm_record.rowid) at that pass
 *   index_indexed                   current FTS row count
 *   index_pending                   changes left for the next pass (0 when synced)
 *   index_lag                       max commit -> index-visible latency (ms) of
 *                                   the last successful pass that indexed rows
 *   index_lag_max                   historical max of index_lag
 *   index_retry                     cumulative failed indexing attempts
 *   index_last_attempt_at           ISO time of the last attempt (ok or failed)
 *   index_last_success_at           ISO time of the last success
 *   index_last_error                last failure detail, '' after a success
 *   index_rebuild_count             successful rebuild() calls
 *   index_backend                   'fts5'
 *   index_schema_version            1
 *
 *   `index_lag` is the last observed write-to-visible latency, not the age of
 *   the current backlog. FM-11: getStatus() uses the transaction-maintained
 *   record_index_dirty queue for a cheap pending=0 check and falls back to the
 *   read-only full analyzeIndex() diff only when the queue/watermark
 *   invariants look unexpected.
 *
 * search(cue, opts)
 *   Read-only. It never creates the FTS table and never writes fm_meta.
 *   `cue` is a string, string[], or a small object with query/text/herWords
 *   and clues/entities. It first uses the FTS5 table (bigram/substring grams);
 *   if FTS5 is unavailable, the table is missing, the query errors, or the FTS
 *   path yields no visible hit it falls back to a canonical keyword scan.
 *   It applies the same hard filters as recall: canonical state must be
 *   active/provisional, paused records are excluded (no bypass option),
 *   record.scope must equal the channel, validFrom/validTo/expiresAt must be
 *   valid at `now`, fm_tombstone always wins, and active DoNotMention entries
 *   (record id or term; scope/expiry/revocation checked) apply. DoNotMention
 *   is loaded by sessionId + channelId; both default to the owner:desk
 *   context. The FTS candidate set is fetched WITHOUT a pre-filter LIMIT and
 *   filtered first, so ghost/paused rows can never crowd out visible matches.
 *   Hits are candidate-only `{recordId, score, relevance, matchedTerms, via,
 *   dormant}` — never a hydrated record or gist/herWords text. Mode ranking,
 *   final injection and sanitization remain Recall Router's job (M15-04).
 *   With sqlite-vec unavailable the result reports backend 'fts5' (or
 *   'keyword' on fallback) and vector.available=false. No extension is loaded.
 *
 *   opts: { limit|topK, now?, sessionId?, channelId? (or legacy scope alias) }.
 *   There is deliberately no includePaused/includeExpired bypass option.
 */

import { createHash, randomUUID } from 'node:crypto';
import { toEpochMs, toIsoTime } from '../core/time.mjs';
import { activeDoNotMentions, makeDoNotMentionMatcher } from '../services/dnm.mjs';

export const RECORD_INDEX_FTS_TABLE = 'record_index_fts';
/**
 * FM-11: transaction-maintained dirty-record queue. Triggers on the canonical
 * write tables enqueue record ids in the same transaction as the write, so an
 * empty queue is a cheap proof that no canonical text/state changed since the
 * last successful index pass. It is derived state (never fm_*): getStatus()
 * can check one small table instead of re-reading and re-tokenizing fm_record.
 */
export const RECORD_INDEX_DIRTY_TABLE = 'record_index_dirty';
export const INDEX_SCHEMA_VERSION = 1;
export const INDEX_AUDIT_ACTIONS = Object.freeze({ FAILED: 'index_failed' });

const DIRTY_TRIGGER_NAMES = Object.freeze([
  'record_index_dirty_record_ai',
  'record_index_dirty_record_au',
  'record_index_dirty_record_ad',
  'record_index_dirty_tombstone_ai',
  'record_index_dirty_tombstone_au',
  'record_index_dirty_tombstone_ad',
]);

const DIRTY_TRACKING_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS ${RECORD_INDEX_DIRTY_TABLE} (
     record_id TEXT PRIMARY KEY
   )`,
  `CREATE TRIGGER IF NOT EXISTS record_index_dirty_record_ai
   AFTER INSERT ON fm_record
   BEGIN
     INSERT OR IGNORE INTO ${RECORD_INDEX_DIRTY_TABLE}(record_id) VALUES (NEW.id);
   END`,
  // Only the columns analyzeIndex() actually diffs. Touch/importance-only
  // updates (the common write path) must not enqueue a full reindex.
  `CREATE TRIGGER IF NOT EXISTS record_index_dirty_record_au
   AFTER UPDATE OF id, gist, her_words, state ON fm_record
   BEGIN
     INSERT OR IGNORE INTO ${RECORD_INDEX_DIRTY_TABLE}(record_id) VALUES (NEW.id);
     INSERT OR IGNORE INTO ${RECORD_INDEX_DIRTY_TABLE}(record_id) VALUES (OLD.id);
   END`,
  `CREATE TRIGGER IF NOT EXISTS record_index_dirty_record_ad
   AFTER DELETE ON fm_record
   BEGIN
     INSERT OR IGNORE INTO ${RECORD_INDEX_DIRTY_TABLE}(record_id) VALUES (OLD.id);
   END`,
  `CREATE TRIGGER IF NOT EXISTS record_index_dirty_tombstone_ai
   AFTER INSERT ON fm_tombstone
   BEGIN
     INSERT OR IGNORE INTO ${RECORD_INDEX_DIRTY_TABLE}(record_id) VALUES (NEW.record_id);
   END`,
  `CREATE TRIGGER IF NOT EXISTS record_index_dirty_tombstone_au
   AFTER UPDATE ON fm_tombstone
   BEGIN
     INSERT OR IGNORE INTO ${RECORD_INDEX_DIRTY_TABLE}(record_id) VALUES (NEW.record_id);
     INSERT OR IGNORE INTO ${RECORD_INDEX_DIRTY_TABLE}(record_id) VALUES (OLD.record_id);
   END`,
  `CREATE TRIGGER IF NOT EXISTS record_index_dirty_tombstone_ad
   AFTER DELETE ON fm_tombstone
   BEGIN
     INSERT OR IGNORE INTO ${RECORD_INDEX_DIRTY_TABLE}(record_id) VALUES (OLD.record_id);
   END`,
]);

/** fm_meta keys owned by this module. */
export const INDEX_META = Object.freeze({
  watermark: 'index_watermark',
  watermarkRevision: 'index_watermark_revision',
  watermarkRecords: 'index_watermark_records',
  watermarkMaxRowId: 'index_watermark_max_rowid',
  indexed: 'index_indexed',
  pending: 'index_pending',
  lag: 'index_lag',
  lagMax: 'index_lag_max',
  retry: 'index_retry',
  lastAttemptAt: 'index_last_attempt_at',
  lastSuccessAt: 'index_last_success_at',
  lastError: 'index_last_error',
  rebuildCount: 'index_rebuild_count',
  backend: 'index_backend',
  schemaVersion: 'index_schema_version',
});

const FTS_DDL = `CREATE VIRTUAL TABLE ${RECORD_INDEX_FTS_TABLE} USING fts5(
  record_id UNINDEXED,
  gist,
  her_words,
  grams,
  tokenize = 'unicode61'
)`;

const INDEXABLE_STATES = new Set(['active', 'provisional']);
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 100;
const VECTOR_FALLBACK = 'fts5+keyword';

// ---------------------------------------------------------------------------
// Cue / gram tokenisation
// ---------------------------------------------------------------------------

const WORD_RUN = /[\p{L}\p{N}]+/gu;
const HAN_RUN = /^\p{Script=Han}+$/u;
const HAN_STOP_CHARS = new Set(Array.from('的了呢吧啊我你他她它是吗在有就也和与这那个一会能要想要说把被给到去来上下里中么什很还又都只而或但因所之其及等着过得地'));
const HAN_STOP_BIGRAMS = new Set([
  '什么', '怎么', '为什么', '这个', '那个', '就是', '还是', '我们', '你们', '他们', '她们',
  '可以', '一个', '没有', '不是', '但是', '然后', '因为', '所以', '如果', '知道', '真的',
  '已经', '现在', '时候', '觉得', '记得', '一下', '这样', '那样', '这里', '那里', '可能',
]);
const LATIN_STOP = new Set([
  'the', 'and', 'for', 'are', 'was', 'were', 'that', 'this', 'with', 'from', 'have', 'has',
  'had', 'you', 'your', 'but', 'not', 'can', 'will', 'would', 'should', 'could', 'about',
  'into', 'then', 'than', 'them', 'they', 'its', 'it', 'is', 'in', 'on', 'of', 'to', 'a', 'an', 'i',
]);

function normalizeText(value) {
  return typeof value === 'string' ? value.normalize('NFKC').toLowerCase() : '';
}

/**
 * Query terms: CJK bigrams + short whole Han runs + Latin words. This mirrors
 * the recall service's cue tokenizer so an FTS hit means the same thing a
 * keyword hit means.
 * @param {string} text
 * @returns {Array<{term: string, weight: number}>}
 */
export function extractIndexTerms(text) {
  const normalized = normalizeText(text);
  const weights = new Map();
  const add = (term, weight) => {
    if (!term) return;
    const prior = weights.get(term);
    if (prior === undefined || prior < weight) weights.set(term, weight);
  };

  for (const run of normalized.match(WORD_RUN) ?? []) {
    if (HAN_RUN.test(run)) {
      const chars = Array.from(run);
      if (chars.length === 1) {
        if (!HAN_STOP_CHARS.has(run)) add(run, 0.5);
      } else {
        for (let index = 0; index + 1 < chars.length; index += 1) {
          const bigram = chars[index] + chars[index + 1];
          if (!HAN_STOP_BIGRAMS.has(bigram)) add(bigram, 1);
        }
        if (chars.length <= 8) add(run, 1.2);
      }
    } else if (run.length >= 2 && !LATIN_STOP.has(run)) {
      add(run, 1.4);
    }
  }
  return [...weights.entries()].slice(0, 48).map(([term, weight]) => ({ term, weight }));
}

/**
 * Index-side gram string for one record. FTS5's unicode61 tokenizer does not
 * split a run of Han characters, so a Chinese cue would not match without
 * these space-separated bigram/unigram tokens. The original gist/her_words
 * columns are stored verbatim next to this derived column.
 * @param {string} text
 * @returns {string}
 */
export function indexGrams(text) {
  const tokens = new Set();
  for (const run of normalizeText(text).match(WORD_RUN) ?? []) {
    if (HAN_RUN.test(run)) {
      const chars = Array.from(run);
      for (const ch of chars) tokens.add(ch);
      for (let index = 0; index + 1 < chars.length; index += 1) {
        tokens.add(chars[index] + chars[index + 1]);
      }
      if (chars.length >= 2) tokens.add(run);
    } else {
      tokens.add(run);
    }
  }
  return [...tokens].join(' ');
}

function gramsFor(gist, herWords) {
  return indexGrams(`${gist ?? ''} ${herWords ?? ''}`);
}

function cueText(cue) {
  if (typeof cue === 'string') return cue;
  if (Array.isArray(cue)) return cue.filter((part) => typeof part === 'string').join(' ');
  if (!isPlainObject(cue)) return '';
  const parts = [];
  for (const key of ['query', 'text', 'cue', 'herWords']) {
    if (typeof cue[key] === 'string') parts.push(cue[key]);
  }
  const clues = isPlainObject(cue.clues) ? cue.clues : null;
  if (clues && typeof clues.herWords === 'string') parts.push(clues.herWords);
  for (const list of [cue.entities, clues?.entities]) {
    if (Array.isArray(list)) {
      for (const entity of list) {
        if (typeof entity === 'string') parts.push(entity);
      }
    }
  }
  return parts.join(' ');
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error) {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.length > 300 ? `${raw.slice(0, 297)}...` : raw;
}

function safeEpochMs(value) {
  if (value === null || value === undefined || value === '') return null;
  try {
    return toEpochMs(value);
  } catch {
    return null;
  }
}

function metaInt(meta, key, fallback = 0) {
  const value = Number(meta[key]);
  return Number.isFinite(value) ? value : fallback;
}

function readMeta(db) {
  const out = {};
  // FM-11: getStatus() is on the recall hot path. Only the index_* counters
  // belong to this module; fm_meta also holds full-body event ledger rows and
  // whole-DB transfer snapshots. Read the index_* key range (a primary-key
  // range seek) instead of materialising every meta value.
  for (const row of db.prepare(
    "SELECT key, value FROM fm_meta WHERE key >= 'index_' AND key < 'index`' ORDER BY key",
  ).all()) {
    out[row.key] = row.value;
  }
  return out;
}

function writeMeta(db, entries) {
  const statement = db.prepare(
    `INSERT INTO fm_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  for (const [key, value] of Object.entries(entries)) statement.run(key, String(value));
}

function isFtsTable(db) {
  try {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(RECORD_INDEX_FTS_TABLE);
    return Boolean(row && typeof row.sql === 'string' && /\bUSING\s+fts5\b/i.test(row.sql));
  } catch {
    return false;
  }
}

function tableExists(db, name) {
  try {
    return Boolean(
      db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
    );
  } catch {
    return false;
  }
}

/**
 * Install the dirty queue + canonical write triggers. Idempotent (IF NOT
 * EXISTS). On a database that never had them, seed every existing canonical
 * id so the next catchUp verifies a possibly older index; after the first
 * successful pass the queue is empty and the hot path stays cheap.
 */
function ensureDirtyTracking(db) {
  const existed = tableExists(db, RECORD_INDEX_DIRTY_TABLE);
  for (const sql of DIRTY_TRACKING_DDL) db.exec(sql);
  if (!existed) {
    db.exec(`INSERT OR IGNORE INTO ${RECORD_INDEX_DIRTY_TABLE}(record_id) SELECT id FROM fm_record`);
    db.exec(
      `INSERT OR IGNORE INTO ${RECORD_INDEX_DIRTY_TABLE}(record_id) SELECT record_id FROM fm_tombstone`,
    );
  }
  return !existed;
}

function dirtyTrackingReady(db) {
  try {
    if (!tableExists(db, RECORD_INDEX_DIRTY_TABLE)) return false;
    const placeholders = DIRTY_TRIGGER_NAMES.map(() => '?').join(', ');
    const row = db.prepare(
      `SELECT COUNT(*) AS n FROM sqlite_master
       WHERE type = 'trigger' AND name IN (${placeholders})`,
    ).get(...DIRTY_TRIGGER_NAMES);
    return Number(row?.n) === DIRTY_TRIGGER_NAMES.length;
  } catch {
    return false;
  }
}

function countDirtyRecords(db) {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${RECORD_INDEX_DIRTY_TABLE}`).get();
    return Number.isFinite(row?.n) ? row.n : null;
  } catch {
    return null;
  }
}

function normalizeLimit(raw) {
  const number = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(number)) return DEFAULT_SEARCH_LIMIT;
  const integer = Math.trunc(number);
  if (integer < 0) return DEFAULT_SEARCH_LIMIT;
  return Math.min(integer, MAX_SEARCH_LIMIT);
}

function buildMatchQuery(terms) {
  return terms
    .slice(0, 32)
    .map(({ term }) => `"${term.replaceAll('"', '""')}"*`)
    .join(' OR ');
}

// ---------------------------------------------------------------------------
// Hard-filter helpers shared with the recall rules (no Touch / no writes).
// A candidate hit must pass the same visibility gate as recall: canonical
// state, paused, record scope, validFrom/validTo/expiresAt and active
// DoNotMention (record id / term, scope-applicable, unexpired, unrevoked).
// ---------------------------------------------------------------------------

/**
 * Build the same DoNotMention hard filter recall-service applies. Target
 * `record` matches by id; target `term` blocks any record whose normalized
 * gist/herWords contains the normalized term. Inactive, revoked or expired
 * entries do not apply; entries whose scope does not cover this session /
 * channel do not apply either. M15-07: this now uses the shared dnm.mjs
 * matcher (same scope/expiry/revocation semantics as recall/projection).
 */
function loadDoNotMentionMatcher(db, { sessionId, channelId, nowMs }) {
  const rows = db.prepare(
    `SELECT scope, target, state, revoked_at AS revokedAt, expires_at AS expiresAt
     FROM fm_do_not_mention`,
  ).all();
  return makeDoNotMentionMatcher(activeDoNotMentions(rows, nowMs), { sessionId, channelId });
}

function timeField(value) {
  if (value === null || value === undefined || value === '') {
    return { present: false, ms: null, invalid: false };
  }
  try {
    return { present: true, ms: toEpochMs(value), invalid: false };
  } catch {
    return { present: true, ms: null, invalid: true };
  }
}

/**
 * Same validity rules as recall-service: unreadable time fails closed;
 * validFrom in the future hides the record; validTo / expiresAt at or before
 * now hide it. A missing bound means no bound.
 */
function recordTimeValid(record, nowMs) {
  if (nowMs === null) return false;
  const validFrom = timeField(record.validFrom);
  if (validFrom.invalid) return false;
  if (validFrom.present && validFrom.ms > nowMs) return false;
  const validTo = timeField(record.validTo);
  if (validTo.invalid) return false;
  if (validTo.present && validTo.ms <= nowMs) return false;
  const expiresAt = timeField(record.expiresAt);
  if (expiresAt.invalid) return false;
  if (expiresAt.present && expiresAt.ms <= nowMs) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Optional sqlite-vec detection
// ---------------------------------------------------------------------------

/**
 * Read-only capability probe. It never calls loadExtension(), never imports a
 * package and never contacts a service. If a sqlite-vec extension happens to
 * be statically built into the SQLite connection vec_version() succeeds; the
 * M15-03 path still reports it as detected-but-not-used (FTS5 + keyword stay
 * the active, rebuildable path). Otherwise the fallback is clearly reported.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function detectVectorSupport(db) {
  try {
    const row = db.prepare('SELECT vec_version() AS version').get();
    return {
      engine: 'sqlite-vec',
      available: true,
      loaded: true,
      used: false,
      version: row?.version === undefined || row?.version === null ? null : String(row.version),
      fallback: VECTOR_FALLBACK,
      reason: 'sqlite-vec functions are present, but M15-03 keeps FTS5 + keyword as the active path (no vector table is written)',
    };
  } catch {
    return {
      engine: 'sqlite-vec',
      available: false,
      loaded: false,
      used: false,
      version: null,
      fallback: VECTOR_FALLBACK,
      reason: 'sqlite-vec is not available on this node:sqlite connection; optional extension not loaded, using FTS5 + keyword fallback',
    };
  }
}

// ---------------------------------------------------------------------------
// Derived-table diff / rebuild
// ---------------------------------------------------------------------------

function ensureFtsTable(db) {
  if (isFtsTable(db)) return { created: false, repaired: false };
  // A same-named ordinary table (or a malformed virtual table) is derived
  // state only: replace it, never the canonical data.
  const repaired = tableExists(db, RECORD_INDEX_FTS_TABLE);
  if (repaired) db.exec(`DROP TABLE "${RECORD_INDEX_FTS_TABLE}"`);
  db.exec(FTS_DDL);
  return { created: true, repaired };
}

/**
 * Read-only diff between canonical fm_record and record_index_fts. No schema
 * creation here: search/getStatus use it too and must stay read-only.
 */
function analyzeIndex(db) {
  const canonical = db.prepare(
    `SELECT rowid AS rid, id, gist, her_words AS herWords, state,
            updated_at AS updatedAt, created_at AS createdAt
     FROM fm_record ORDER BY id`,
  ).all();
  const tombstoned = new Set(
    db.prepare('SELECT record_id AS recordId FROM fm_tombstone').all()
      .map((row) => row.recordId),
  );

  const desired = new Map();
  let maxRowId = 0;
  for (const row of canonical) {
    if (Number.isFinite(row.rid) && row.rid > maxRowId) maxRowId = row.rid;
    if (tombstoned.has(row.id)) continue;
    if (!INDEXABLE_STATES.has(row.state)) continue;
    const gist = row.gist ?? '';
    const herWords = row.herWords ?? null;
    desired.set(row.id, {
      recordId: row.id,
      gist,
      herWords,
      grams: gramsFor(gist, herWords),
      updatedAt: row.updatedAt,
      createdAt: row.createdAt,
    });
  }

  const hasFts = isFtsTable(db);
  const fts = new Map();
  const duplicates = new Set();
  let ftsCount = 0;
  if (hasFts) {
    const rows = db.prepare(
      `SELECT record_id AS recordId, gist, her_words AS herWords, grams
       FROM ${RECORD_INDEX_FTS_TABLE}`,
    ).all();
    ftsCount = rows.length;
    for (const row of rows) {
      if (typeof row.recordId !== 'string') continue;
      if (fts.has(row.recordId)) duplicates.add(row.recordId);
      fts.set(row.recordId, row);
    }
  }

  const toIndex = [];
  let unchanged = 0;
  for (const entry of desired.values()) {
    const current = fts.get(entry.recordId);
    if (
      duplicates.has(entry.recordId)
      || !current
      || current.gist !== entry.gist
      || (current.herWords ?? null) !== entry.herWords
      || current.grams !== entry.grams
    ) {
      toIndex.push(entry);
    } else {
      unchanged += 1;
    }
  }
  toIndex.sort((left, right) => (left.recordId < right.recordId ? -1 : left.recordId > right.recordId ? 1 : 0));

  const toRemove = [];
  for (const recordId of fts.keys()) {
    if (!desired.has(recordId)) toRemove.push(recordId);
  }
  toRemove.sort();

  return {
    hasFts,
    canonicalCount: canonical.length,
    maxRowId,
    desired,
    ftsCount,
    ftsIds: fts,
    toIndex,
    toRemove,
    unchanged,
    pending: toIndex.length + toRemove.length,
  };
}

function writeSuccessMeta(db, {
  nowIso,
  previous,
  canonicalCount,
  maxRowId,
  indexedCount,
  lagMs,
  rebuild,
}) {
  const revision = metaInt(previous, INDEX_META.watermarkRevision) + 1;
  const previousLag = metaInt(previous, INDEX_META.lag);
  const previousLagMax = metaInt(previous, INDEX_META.lagMax);
  const nextLag = lagMs === null ? previousLag : lagMs;
  const nextLagMax = lagMs === null ? previousLagMax : Math.max(previousLagMax, lagMs);
  const rebuildCount = metaInt(previous, INDEX_META.rebuildCount) + (rebuild ? 1 : 0);
  const retry = metaInt(previous, INDEX_META.retry);

  writeMeta(db, {
    [INDEX_META.watermark]: nowIso,
    [INDEX_META.watermarkRevision]: revision,
    [INDEX_META.watermarkRecords]: canonicalCount,
    [INDEX_META.watermarkMaxRowId]: maxRowId,
    [INDEX_META.indexed]: indexedCount,
    [INDEX_META.pending]: 0,
    [INDEX_META.lag]: nextLag,
    [INDEX_META.lagMax]: nextLagMax,
    [INDEX_META.retry]: retry,
    [INDEX_META.lastAttemptAt]: nowIso,
    [INDEX_META.lastSuccessAt]: nowIso,
    [INDEX_META.lastError]: '',
    [INDEX_META.rebuildCount]: rebuildCount,
    [INDEX_META.backend]: 'fts5',
    [INDEX_META.schemaVersion]: INDEX_SCHEMA_VERSION,
  });

  return {
    watermarkAt: nowIso,
    watermarkRevision: revision,
    nextLag,
    nextLagMax,
    rebuildCount,
    retry,
  };
}

// ---------------------------------------------------------------------------
// createIndexer
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   repository: object,
 *   db?: import('node:sqlite').DatabaseSync,
 *   now?: unknown | (() => unknown),
 * }} options
 */
export function createIndexer(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createIndexer requires an options object');
  const repository = options.repository;
  if (
    !repository
    || typeof repository !== 'object'
    || typeof repository.transaction !== 'function'
    || typeof repository.getRecord !== 'function'
    || typeof repository.findRecords !== 'function'
  ) {
    throw new TypeError(
      'createIndexer: repository must expose transaction, getRecord and findRecords',
    );
  }

  let db = options.db ?? null;
  if (db === null && typeof repository.getRawConnection === 'function') {
    db = repository.getRawConnection();
  }
  if (
    !db
    || typeof db.prepare !== 'function'
    || typeof db.exec !== 'function'
  ) {
    throw new TypeError(
      'createIndexer: pass { db } or expose repository.getRawConnection() for the derived index',
    );
  }

  const nowOption = options.now;

  // FM-11: cheap dirty tracking is schema-only (no canonical scan). It is
  // installed once at construction so a pre-existing synced database also
  // gets the hot path without waiting for a write to run catchUp. Any failure
  // degrades getStatus() to the full analyzeIndex() path (never blocks opens).
  try {
    ensureDirtyTracking(db);
  } catch {
    // Lazy retry in catchUp()/rebuild(); getStatus() will detect the missing
    // queue via dirtyTrackingReady() and use the full diff.
  }

  function resolveNow(input) {
    let value;
    if (isPlainObject(input)) value = input.now;
    else value = input;
    if (value === undefined) {
      value = typeof nowOption === 'function' ? nowOption() : nowOption;
    }
    if (value === undefined) value = new Date();
    return toIsoTime(value, 'now');
  }

  function transaction(fn) {
    return repository.transaction(fn);
  }

  function recordFailure(kind, nowIso, error) {
    let pending = null;
    let indexed = null;
    try {
      const analysis = analyzeIndex(db);
      pending = analysis.pending;
      indexed = analysis.ftsCount;
    } catch {
      // The failure may be a damaged/missing FTS table; metrics still matter.
    }
    let retry = null;
    try {
      transaction(() => {
        const previous = readMeta(db);
        retry = metaInt(previous, INDEX_META.retry) + 1;
        const detail = errorMessage(error);
        const detailHash = createHash('sha256').update(detail).digest('hex');
        // policy_version is not an index_* key; read just that one row for
        // the failure audit (the hot path above must stay index-only).
        let policyVersion = 'v1.1';
        try {
          const policyRow = db.prepare('SELECT value FROM fm_meta WHERE key = ?').get('policy_version');
          if (typeof policyRow?.value === 'string' && policyRow.value.length > 0) {
            policyVersion = policyRow.value;
          }
        } catch { /* keep the default */ }
        const entries = {
          [INDEX_META.retry]: retry,
          [INDEX_META.lastAttemptAt]: nowIso,
          [INDEX_META.lastError]: detail,
          [INDEX_META.backend]: 'fts5',
          [INDEX_META.schemaVersion]: INDEX_SCHEMA_VERSION,
        };
        if (pending !== null) entries[INDEX_META.pending] = pending;
        if (indexed !== null) entries[INDEX_META.indexed] = indexed;
        writeMeta(db, entries);
        // Failure audit: ids / hashes / enum note only, never record text.
        // The human-readable error stays queryable in index_last_error.
        try {
          db.prepare(
            `INSERT INTO fm_audit
               (id, at, actor, action, object_type, object_id, before_hash, after_hash, policy_version, note)
             VALUES (?, ?, 'provider', ?, 'index', NULL, NULL, ?, ?, ?)`,
          ).run(
            `index_failed_${randomUUID()}`,
            nowIso,
            INDEX_AUDIT_ACTIONS.FAILED,
            detailHash,
            policyVersion,
            `kind=${kind};retry=${retry};detailHash=${detailHash.slice(0, 16)}`,
          );
        } catch {
          // An audit-table problem must not hide the retry counters either.
        }
      });
    } catch {
      // Never throw from the retry bookkeeping: the caller still needs the
      // original indexing failure result and canonical rows stay committed.
    }
    const previous = (() => {
      try {
        return readMeta(db);
      } catch {
        return {};
      }
    })();
    return {
      ok: false,
      code: 'INDEX_FAILED',
      retryable: true,
      kind,
      detail: errorMessage(error),
      indexed: [],
      removed: [],
      unchanged: 0,
      scanned: 0,
      pending: pending === null ? metaInt(previous, INDEX_META.pending) : pending,
      index_lag: metaInt(previous, INDEX_META.lag),
      index_retry: retry === null ? metaInt(previous, INDEX_META.retry) : retry,
      index_lag_max: metaInt(previous, INDEX_META.lagMax),
    };
  }

  function catchUpInternal(nowIso) {
    return transaction(() => {
      ensureFtsTable(db);
      ensureDirtyTracking(db);
      const analysis = analyzeIndex(db);
      const deleteRow = db.prepare(
        `DELETE FROM ${RECORD_INDEX_FTS_TABLE} WHERE record_id = ?`,
      );
      const insertRow = db.prepare(
        `INSERT INTO ${RECORD_INDEX_FTS_TABLE} (record_id, gist, her_words, grams)
         VALUES (?, ?, ?, ?)`,
      );

      const indexed = [];
      for (const entry of analysis.toIndex) {
        deleteRow.run(entry.recordId);
        insertRow.run(entry.recordId, entry.gist, entry.herWords, entry.grams);
        indexed.push(entry.recordId);
      }
      for (const recordId of analysis.toRemove) deleteRow.run(recordId);

      const nowMs = toEpochMs(nowIso, 'now');
      let lagMs = null;
      for (const entry of analysis.toIndex) {
        const committed = safeEpochMs(entry.updatedAt) ?? safeEpochMs(entry.createdAt) ?? nowMs;
        const lag = Math.max(0, nowMs - committed);
        lagMs = lagMs === null ? lag : Math.max(lagMs, lag);
      }

      // The diff above is the authoritative state now: an empty queue means
      // the FTS rows, canonical rows and success meta committed together.
      db.exec(`DELETE FROM ${RECORD_INDEX_DIRTY_TABLE}`);
      const previous = readMeta(db);
      const meta = writeSuccessMeta(db, {
        nowIso,
        previous,
        canonicalCount: analysis.canonicalCount,
        maxRowId: analysis.maxRowId,
        indexedCount: analysis.desired.size,
        lagMs,
        rebuild: false,
      });
      return {
        ok: true,
        kind: 'catchUp',
        indexed,
        removed: [...analysis.toRemove],
        unchanged: analysis.unchanged,
        scanned: analysis.canonicalCount,
        eligible: analysis.desired.size,
        pending: 0,
        index_lag: meta.nextLag,
        index_lag_max: meta.nextLagMax,
        index_retry: meta.retry,
        watermark: meta.watermarkAt,
        watermark_revision: meta.watermarkRevision,
        indexed_count: analysis.desired.size,
      };
    });
  }

  /**
   * Incremental reconciliation from canonical. Returns a result object; an
   * indexing failure is reported as { ok:false, code:'INDEX_FAILED' } (the
   * canonical rows are not touched) and is retried by the next call.
   */
  function catchUp(input) {
    const nowIso = resolveNow(input);
    try {
      return catchUpInternal(nowIso);
    } catch (error) {
      return recordFailure('catchUp', nowIso, error);
    }
  }

  function rebuildInternal(nowIso) {
    return transaction(() => {
      // Drop and recreate so a deleted, corrupt or wrong-shape derived table
      // is repaired from canonical. SQLite makes this DDL transactional, so a
      // failed rebuild restores the previous index.
      if (tableExists(db, RECORD_INDEX_FTS_TABLE)) {
        db.exec(`DROP TABLE "${RECORD_INDEX_FTS_TABLE}"`);
      }
      db.exec(FTS_DDL);
      ensureDirtyTracking(db);
      const analysis = analyzeIndex(db);
      const insertRow = db.prepare(
        `INSERT INTO ${RECORD_INDEX_FTS_TABLE} (record_id, gist, her_words, grams)
         VALUES (?, ?, ?, ?)`,
      );
      // analyzeIndex() walks fm_record ORDER BY id, so rowids and content are
      // deterministic across repeated rebuilds.
      const indexed = [];
      for (const entry of analysis.desired.values()) {
        insertRow.run(entry.recordId, entry.gist, entry.herWords, entry.grams);
        indexed.push(entry.recordId);
      }
      db.exec(`DELETE FROM ${RECORD_INDEX_DIRTY_TABLE}`);
      const previous = readMeta(db);
      const meta = writeSuccessMeta(db, {
        nowIso,
        previous,
        canonicalCount: analysis.canonicalCount,
        maxRowId: analysis.maxRowId,
        indexedCount: analysis.desired.size,
        lagMs: null,
        rebuild: true,
      });
      return {
        ok: true,
        kind: 'rebuild',
        rebuilt: true,
        indexed,
        removed: [],
        unchanged: 0,
        scanned: analysis.canonicalCount,
        eligible: analysis.desired.size,
        pending: 0,
        index_lag: meta.nextLag,
        index_lag_max: meta.nextLagMax,
        index_retry: meta.retry,
        watermark: meta.watermarkAt,
        watermark_revision: meta.watermarkRevision,
        rebuild_count: meta.rebuildCount,
        indexed_count: analysis.desired.size,
      };
    });
  }

  /** Full deterministic rebuild of the FTS table from canonical. */
  function rebuild(input) {
    const nowIso = resolveNow(input);
    try {
      return rebuildInternal(nowIso);
    } catch (error) {
      return recordFailure('rebuild', nowIso, error);
    }
  }

  // -------------------------------------------------------------------------
  // search — strictly read-only candidate lookup
  // -------------------------------------------------------------------------

  /**
   * Search-visible = the same hard filters recall applies: canonical state,
   * paused, record scope (channelId), validFrom/validTo/expiresAt and active
   * DoNotMention (id or term). Tombstones always win. There is intentionally
   * no includePaused/scope bypass: a candidate source must not surface
   * records that recall would be forbidden to show.
   */
  function visibleRecord(record, { tombstoned, nowMs, dnm, channelId }) {
    if (!record || typeof record !== 'object') return false;
    if (typeof record.id !== 'string' || record.id.length === 0) return false;
    if (tombstoned.has(record.id)) return false;
    if (!INDEXABLE_STATES.has(record.state)) return false;
    if (record.paused === true) return false;
    const scope = record.scope === undefined ? 'owner:desk' : record.scope;
    if (scope !== channelId) return false;
    if (!recordTimeValid(record, nowMs)) return false;
    if (dnm.blocksRecord(record)) return false;
    return true;
  }

  function matchedTerms(record, terms) {
    const haystack = `${normalizeText(record.gist)} ${normalizeText(record.herWords)}`;
    const matched = terms.filter(({ term }) => haystack.includes(term));
    const matchedWeight = matched.reduce((sum, { weight }) => sum + weight, 0);
    const totalWeight = terms.reduce((sum, { weight }) => sum + weight, 0);
    return { matched, matchedWeight, totalWeight };
  }

  function scoreOf(record, matchedInfo) {
    const relevance = matchedInfo.totalWeight > 0
      ? Math.min(1, matchedInfo.matchedWeight / matchedInfo.totalWeight)
      : 0;
    const importance = Number.isFinite(record.importance) ? record.importance : 0.5;
    const retrieval = Number.isFinite(record.retrievalStrength) ? record.retrievalStrength : 1;
    return {
      relevance,
      score: 0.70 * relevance + 0.20 * importance + 0.10 * retrieval,
    };
  }

  function search(cue, searchOptions = {}) {
    const opts = isPlainObject(searchOptions) ? searchOptions : {};
    const limit = normalizeLimit(opts.limit ?? opts.topK);
    const vector = detectVectorSupport(db);
    try {
      const text = cueText(cue);
      const terms = extractIndexTerms(text);
      if (terms.length === 0 || limit === 0) {
        return {
          ok: true,
          backend: 'fts5',
          ftsUsed: false,
          fallback: limit === 0 ? 'limit-zero' : 'no-cue-terms',
          vector,
          terms: terms.map(({ term }) => term),
          hits: [],
          total: 0,
        };
      }

      let nowMs;
      try {
        nowMs = toEpochMs(resolveNow(opts.now), 'now');
      } catch {
        return {
          ok: false,
          code: 'UNAVAILABLE',
          detail: 'search time unavailable',
          backend: 'keyword',
          ftsUsed: false,
          vector,
          terms: terms.map(({ term }) => term),
          hits: [],
          total: 0,
        };
      }
      // Session/channel are only used for DoNotMention scope + record scope.
      // They are not an authorization decision: handle/internal gate does
      // that; direct indexer callers default to the owner:desk channel just
      // like recall-service's contextOf().
      const sessionId = typeof opts.sessionId === 'string' ? opts.sessionId : '';
      const channelId = typeof opts.channelId === 'string'
        ? opts.channelId
        : (typeof opts.scope === 'string' ? opts.scope : 'owner:desk');
      const tombstoned = new Set(
        db.prepare('SELECT record_id AS recordId FROM fm_tombstone').all()
          .map((row) => row.recordId),
      );
      const dnm = loadDoNotMentionMatcher(db, { sessionId, channelId, nowMs });
      const filter = { tombstoned, nowMs, dnm, channelId };
      const seen = new Set();
      let ftsError = null;
      let ftsCandidateCount = 0;
      const candidates = [];

      if (isFtsTable(db)) {
        try {
          const match = buildMatchQuery(terms);
          // R5-F3: do NOT put LIMIT here. A stale tombstone ghost or a paused
          // row must not steal a slot from a visible match. Fetch all FTS
          // candidates, apply the canonical hard filters, then sort + quota.
          const candidateRows = db.prepare(
            `SELECT record_id AS recordId FROM ${RECORD_INDEX_FTS_TABLE}
             WHERE ${RECORD_INDEX_FTS_TABLE} MATCH ?
             ORDER BY bm25(${RECORD_INDEX_FTS_TABLE})`,
          ).all(match);
          ftsCandidateCount = candidateRows.length;
          for (const row of candidateRows) {
            const recordId = row.recordId;
            if (typeof recordId !== 'string' || seen.has(recordId)) continue;
            seen.add(recordId);
            let record;
            try {
              record = repository.getRecord(recordId);
            } catch {
              record = null;
            }
            if (!visibleRecord(record, filter)) continue;
            const matchedInfo = matchedTerms(record, terms);
            if (matchedInfo.matched.length === 0) continue;
            candidates.push({ record, hit: makeHit(record, matchedInfo, 'fts5') });
          }
        } catch (error) {
          ftsError = errorMessage(error);
        }
      } else {
        ftsError = 'fts5-table-missing';
      }

      let backend = 'fts5';
      let fallback = null;
      if (candidates.length === 0) {
        backend = 'keyword';
        fallback = ftsError !== null
          ? 'fts5-unavailable'
          : (ftsCandidateCount > 0 ? 'fts5-no-visible-hit' : 'fts5-empty');
        const records = repository.findRecords({});
        for (const record of Array.isArray(records) ? records : []) {
          if (!visibleRecord(record, filter)) continue;
          const matchedInfo = matchedTerms(record, terms);
          if (matchedInfo.matched.length === 0) continue;
          candidates.push({ record, hit: makeHit(record, matchedInfo, 'keyword') });
        }
      }

      candidates.sort((left, right) => {
        const leftHit = left.hit;
        const rightHit = right.hit;
        if (rightHit.score !== leftHit.score) return rightHit.score - leftHit.score;
        if ((right.record.importance ?? 0) !== (left.record.importance ?? 0)) {
          return (right.record.importance ?? 0) - (left.record.importance ?? 0);
        }
        if ((right.record.retrievalStrength ?? 0) !== (left.record.retrievalStrength ?? 0)) {
          return (right.record.retrievalStrength ?? 0) - (left.record.retrievalStrength ?? 0);
        }
        const leftCreated = left.record.createdAt ?? '';
        const rightCreated = right.record.createdAt ?? '';
        if (leftCreated !== rightCreated) return leftCreated < rightCreated ? -1 : 1;
        return leftHit.recordId < rightHit.recordId ? -1 : leftHit.recordId > rightHit.recordId ? 1 : 0;
      });
      const total = candidates.length;
      const hits = candidates.slice(0, limit).map((candidate) => candidate.hit);
      return {
        ok: true,
        backend,
        ftsUsed: backend === 'fts5',
        ftsError,
        fallback,
        vector,
        terms: terms.map(({ term }) => term),
        hits,
        total,
      };
    } catch (error) {
      return {
        ok: false,
        code: 'UNAVAILABLE',
        detail: errorMessage(error),
        backend: 'keyword',
        ftsUsed: false,
        vector,
        terms: [],
        hits: [],
        total: 0,
      };
    }
  }

  function makeHit(record, matchedInfo, via) {
    const { relevance, score } = scoreOf(record, matchedInfo);
    // Candidate only: never return the hydrated record/gist/herWords. The
    // Recall Router (M15-04) re-hydrates ids under its own sanitization.
    return {
      recordId: record.id,
      score,
      relevance,
      matchedTerms: matchedInfo.matched.map(({ term }) => term),
      via,
      dormant: record.entry === 'curiosity' && record.curiosityState === 'dormant',
    };
  }

  // -------------------------------------------------------------------------
  // status / metrics — read-only
  // -------------------------------------------------------------------------

  function getStatus() {
    let meta = {};
    try {
      meta = readMeta(db);
    } catch {
      meta = {};
    }
    const hasFts = isFtsTable(db);
    const stalePending = metaInt(meta, INDEX_META.pending);
    const staleIndexed = metaInt(meta, INDEX_META.indexed);
    const watermarkAtRaw = meta[INDEX_META.watermark] ?? null;
    let analysis = null;
    let analysisError = null;
    let pending;
    let pendingToIndex = null;
    let pendingToRemove = null;
    let indexed;
    let eligible = null;
    let canonical = null;
    let cheap = false;

    // FM-11 hot path: the dirty queue is maintained by canonical-write
    // triggers in the same transaction as the write. An empty queue plus a
    // clean last-success watermark means the FTS rows already match the
    // canonical rows, so skip the O(records) text/tokenize diff entirely.
    // Anything unexpected (missing FTS/queue/triggers, non-zero meta pending,
    // count mismatch) falls back to the authoritative analyzeIndex() pass.
    if (hasFts && watermarkAtRaw !== null && stalePending === 0 && dirtyTrackingReady(db)) {
      const dirty = countDirtyRecords(db);
      if (dirty === 0) {
        try {
          const countRow = db
            .prepare(`SELECT COUNT(*) AS n FROM ${RECORD_INDEX_FTS_TABLE}`)
            .get();
          const ftsCount = Number(countRow?.n);
          if (Number.isFinite(ftsCount) && ftsCount === staleIndexed) {
            cheap = true;
            pending = 0;
            pendingToIndex = 0;
            pendingToRemove = 0;
            indexed = ftsCount;
            eligible = ftsCount;
            canonical = metaInt(meta, INDEX_META.watermarkRecords);
          }
        } catch {
          cheap = false;
        }
      } else if (dirty !== null) {
        // Dirty ids are pending work. The queue is exact; the index/remove
        // split (and current canonical/eligible counts) only appear after the
        // next reconciliation, so report them as unknown rather than lying.
        cheap = true;
        pending = dirty;
        indexed = staleIndexed;
        eligible = staleIndexed;
        canonical = metaInt(meta, INDEX_META.watermarkRecords);
      }
    }

    if (!cheap) {
      try {
        analysis = analyzeIndex(db);
      } catch (error) {
        analysisError = errorMessage(error);
      }
      pending = analysis === null ? stalePending : analysis.pending;
      indexed = analysis === null ? staleIndexed : (analysis.hasFts ? analysis.ftsCount : 0);
      eligible = analysis === null ? null : analysis.desired.size;
      canonical = analysis === null ? null : analysis.canonicalCount;
      pendingToIndex = analysis === null ? null : analysis.toIndex.length;
      pendingToRemove = analysis === null ? null : analysis.toRemove.length;
    }
    const vector = detectVectorSupport(db);
    const indexLag = metaInt(meta, INDEX_META.lag);
    const indexRetry = metaInt(meta, INDEX_META.retry);
    const indexLagMax = metaInt(meta, INDEX_META.lagMax);
    const rebuildCount = metaInt(meta, INDEX_META.rebuildCount);
    const watermark = watermarkAtRaw === null
      ? null
      : {
        at: watermarkAtRaw,
        revision: metaInt(meta, INDEX_META.watermarkRevision),
        records: metaInt(meta, INDEX_META.watermarkRecords),
        maxRowId: metaInt(meta, INDEX_META.watermarkMaxRowId),
      };
    const lastSuccessAt = meta[INDEX_META.lastSuccessAt] || null;
    const lastAttemptAt = meta[INDEX_META.lastAttemptAt] || null;
    const lastError = meta[INDEX_META.lastError] || null;
    const metrics = {
      index_lag: indexLag,
      index_retry: indexRetry,
      index_lag_max: indexLagMax,
      pending,
      pending_to_index: pendingToIndex,
      pending_to_remove: pendingToRemove,
      indexed,
      eligible,
      canonical,
      rebuild_count: rebuildCount,
      last_success_at: lastSuccessAt,
      last_attempt_at: lastAttemptAt,
      last_error: lastError,
      watermark_at: watermarkAtRaw,
      backend: hasFts ? 'fts5' : 'keyword',
      vector_available: vector.available,
      rebuildable: true,
      rebuildable_ratio: 1,
    };
    return {
      ok: analysisError === null,
      ...(analysisError === null ? {} : { code: 'INDEX_STATUS_DEGRADED', detail: analysisError }),
      initialized: hasFts,
      backend: hasFts ? 'fts5' : 'keyword',
      primaryBackend: 'fts5',
      fallbackBackend: 'keyword',
      vector,
      watermark,
      watermarkAt: watermarkAtRaw,
      canonical,
      eligible,
      indexed,
      pending,
      pendingToIndex,
      pendingToRemove,
      index_lag: indexLag,
      index_retry: indexRetry,
      index_lag_max: indexLagMax,
      rebuild_count: rebuildCount,
      last_success_at: lastSuccessAt,
      last_attempt_at: lastAttemptAt,
      last_error: lastError,
      metrics,
    };
  }

  function metrics() {
    const status = getStatus();
    return { ok: status.ok, ...status.metrics };
  }

  function detectVector() {
    return detectVectorSupport(db);
  }

  return Object.freeze({
    catchUp,
    syncPending: catchUp,
    rebuild,
    search,
    getStatus,
    metrics,
    detectVectorSupport: detectVector,
  });
}
