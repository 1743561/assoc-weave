/**
 * M2-03 — export / delete cleanup (local, owner:desk layer).
 *
 * 依据 design v1.1 / architecture v1.1 / 任务 M2-03:
 *   - forget 在同一事务里抹掉 am_record 正文（gist / her_words）并删 FTS 行；
 *     tombstone、audit、证据账本、touch 来路都保留（设计："审计与证据不能随
 *     记录消失"）。am_record 行不 DELETE。
 *   - FTS 是派生索引：删除失败时直接 DROP 整张派生表（可重建）以失败关闭，
 *     绝不让已抹正文继续可搜；新的 forget 不会再被索引器 rebuild 复活。
 *   - 向量（sqlite-vec 可选，本环境不可用）走 fallback：任何向量候选都必须
 *     先回 canonical 看 tombstone / state / paused / scope / 有效期；本模块
 *     的 filterVectorCandidates() 就是那道闸。FTS5+keyword 永远可用。
 *   - am_idempotency 回执与 am_audit 只允许 id/hash/枚举：它们本就不存正文
 *     （repository.safeResultSummary / auditChange）；deletion_residual 再扫
 *     一遍，若在 receipt / audit / meta 里发现被删正文的副本就报非 0。
 *   - 备份/snapshot 文件按保留期轮转（keep 份数 + maxAgeDays）；轮转只管
 *     前缀匹配的文件，不碰任何其他文件。deletion_residual 只算"可检索现场"，
 *     不宣称轮转前/保留期内的备份瞬时为 0（设计明说）。
 *   - 导出只对 owner:desk 开放；默认脱敏（sensitivity != none 的正文打码；
 *     email / 手机 / 路径 / 凭据 / URL query 等打码），并且不含 forgotten 记录。
 *
 * 本模块导出（纯函数，供 control-service 的同事务 path 直接使用）:
 *   removeRecordFromFts(source, recordId) -> { existed, removed, dropped, fts5 }
 *   measureDeletionResidual(store, recordId, { bodyTexts? }) -> report
 *   filterVectorCandidateIds(store, candidates, options?) -> { visible, filtered }
 *   redactExportText(text) -> string
 *   rotateBackupFiles(options) -> { ok, kept, removed, ... }
 *
 * createCleanupService({
 *   store,                  // Repository（同步）
 *   indexer?,               // createIndexer(...)，可选：只用于 residual 的搜索探针
 *   now?, newId?,           // 可选
 *   authorize?, isEnabled?, // 与 control-service 相同的 owner gate 形状
 *   policyVersion?,         // 默认 core POLICY_VERSION
 *   visibilityProbe?,       // 可选 (recordId, bodyTexts) => boolean（测试/宿主注入）
 *   backupDirectory?,       // createBackup/rotateBackups 的默认目录
 * }) -> {
 *   deletionResidual(input | recordId, options?) -> report
 *   measureDeletionResidual: (recordId, options?) -> report
 *   filterVectorCandidates(candidates, options?) -> { ok, visible, filtered }
 *   scrubLegacyForgotten(request?) -> { ok, scanned, scrubbed, ... }
 *   exportData(request) / exportRecords(request) -> { ok, format, records, ... }
 *   createBackup(request?) -> { ok, file, sha256, ... }
 *   rotateBackups(request?) -> { ok, kept, removed, ... }
 *   listBackups(request?) -> { ok, backups }
 * }
 *
 * 权限：exportData / createBackup / rotateBackups 必须 owner:desk（默认与
 * control-service 相同的 sessionId + channelId 检查，也可注入 authorize）。
 * deletionResidual 只返回计数/状态，不含正文，故可作诊断入口直接调用。
 *
 * 设计取舍（详见 design/m2-03-cleanup-report.md）:
 *   - 可删单元 = am_record 的 searchable 正文两列（gist / her_words）与其
 *     FTS5 派生行。证据 / quote / question / appraisal 文本是另账来路，
 *     按设计"审计与证据不能随记录消失"保留；它们不是 recall/read/search
 *     的检索面（forgotten 的 whyRemembered 也已被 control 拒绝）。
 *   - fish 原始 events.jsonl 不属于 provider，本模块不读不写。
 *   - retract 不动正文；它保留版本链（supersedes / supersededBy）且不再
 *     可作 recall 依据（state=retracted 被 recall/indexer 过滤）。
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';
import { POLICY_VERSION } from '../core/constants.mjs';
import { toEpochMs, toIsoTime } from '../core/time.mjs';
import { dnmTimeValid, loadDoNotMentionMatcher } from './dnm.mjs';

export const RECORD_INDEX_FTS_TABLE = 'record_index_fts';
export const CLEANUP_CODES = Object.freeze({
  NOT_OWNER: 'NOT_OWNER',
  INVALID: 'INVALID',
  UNAVAILABLE: 'UNAVAILABLE',
});
export const EXPORT_FORMAT = 'associative-memory-export.v1';
export const BACKUP_PREFIX = 'associative-memory-backup-';
export const BACKUP_KEEP_DEFAULT = 5;
export const BACKUP_MAX_AGE_DAYS_DEFAULT = 30;
export const DELETION_RESIDUAL_NOTE = Object.freeze(
  'deletion_residual counts live searchable surfaces (canonical record body, FTS5, vector candidates, receipts, audit, meta); backups/snapshots rotate by retention and are not counted',
);
/**
 * FM-08: a forget result is only a verified zero when the complete body-text
 * scan actually ran. Without the original body (e.g. a new-opKey retry of an
 * already-forgotten record), a clean structural scan is NOT a verified zero.
 * We keep a tiny, body-free disposition record in am_meta so a later retry can
 * still report the last complete scan's nonzero residual instead of pretending
 * the record is clean. It contains counts/enums only, never gist/herWords.
 */
export const DELETION_RESIDUAL_STATE_VERSION = 1;
export const DELETION_RESIDUAL_STATE_PREFIX = 'deletion_residual.v1:';
export const DELETION_RESIDUAL_STATUS = Object.freeze({
  COMPLETE_SCAN_ZERO: 'complete_scan_zero',
  COMPLETE_SCAN_RESIDUAL: 'complete_scan_residual',
  PARTIAL_SCAN_RESIDUAL: 'partial_scan_residual',
  PREVIOUS_SCAN_RESIDUAL: 'previous_scan_residual_unverified',
  UNVERIFIED_NO_BODY: 'unverified_no_body_basis',
});

const OWNER_DESK = 'owner:desk';
const DAY_MS = 86_400_000;
const REDACTED_SENSITIVE = '[redacted:sensitive]';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Resolve a raw node:sqlite connection from a Repository, a tx, or a db. */
function resolveConnection(source) {
  if (!source) return null;
  if (typeof source.prepare === 'function' && typeof source.exec === 'function') return source;
  if (typeof source.getRawConnection === 'function') {
    try {
      const db = source.getRawConnection();
      if (db && typeof db.prepare === 'function' && typeof db.exec === 'function') return db;
    } catch {
      return null;
    }
  }
  return null;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/** am_meta key for the body-free forget disposition state (FM-08). */
export function deletionResidualStateKey(recordId) {
  return `${DELETION_RESIDUAL_STATE_PREFIX}${recordId}`;
}

/**
 * Read the last disposition state for a forgotten record. Never throws and
 * never returns body text: unknown/corrupt state simply means "no basis".
 */
export function readDeletionResidualState(store, recordId) {
  try {
    if (!store || typeof store.getMeta !== 'function' || !isNonEmptyString(recordId)) return null;
    const raw = store.getMeta(deletionResidualStateKey(recordId));
    if (typeof raw !== 'string' || raw.trim().length === 0) return null;
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed) || parsed.version !== DELETION_RESIDUAL_STATE_VERSION) return null;
    if (parsed.recordId !== recordId || typeof parsed.completeScan !== 'boolean') return null;
    if (parsed.residual !== null && parsed.residual !== undefined
        && !(typeof parsed.residual === 'number' && Number.isFinite(parsed.residual) && parsed.residual >= 0)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function normalizeBodyTexts(value) {
  const raw = Array.isArray(value) ? value : (value === undefined || value === null ? [] : [value]);
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const text = item.trim();
    if (text.length === 0) continue;
    if (!out.includes(text)) out.push(text);
  }
  return out;
}

function ftsState(db) {
  if (!db) return { exists: false, fts5: false };
  try {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(RECORD_INDEX_FTS_TABLE);
    if (!row) return { exists: false, fts5: false };
    return { exists: true, fts5: /\bUSING\s+fts5\b/i.test(row.sql ?? '') };
  } catch {
    return { exists: false, fts5: false };
  }
}

/**
 * Delete the derived FTS5 row(s) for one record. Called INSIDE the caller's
 * forget transaction (same synchronous connection => same transaction), so a
 * canonical commit can never land without the FTS delete.
 *
 * A derived table that cannot be deleted from (corrupt, wrong shape) is
 * dropped: it is always rebuildable from canonical and no longer holds the
 * forgotten text. If even the drop throws the error propagates and the whole
 * forget transaction rolls back.
 *
 * @returns {{existed:boolean, fts5:boolean, removed:number, dropped:boolean,
 *            error?:string}}
 */
export function removeRecordFromFts(source, recordId) {
  if (!isNonEmptyString(recordId)) throw new TypeError('removeRecordFromFts: recordId is required');
  const db = resolveConnection(source);
  if (!db) return { existed: false, fts5: false, removed: 0, dropped: false };
  const state = ftsState(db);
  if (!state.exists) return { existed: false, fts5: false, removed: 0, dropped: false };
  if (!state.fts5) {
    // Not our derived FTS5 table. Never touch a foreign table.
    return { existed: true, fts5: false, removed: 0, dropped: false, error: 'not-fts5' };
  }
  try {
    const info = db
      .prepare(`DELETE FROM ${RECORD_INDEX_FTS_TABLE} WHERE record_id = ?`)
      .run(recordId);
    return {
      existed: true,
      fts5: true,
      removed: Number(info?.changes ?? 0),
      dropped: false,
    };
  } catch (error) {
    // Fail closed: drop the rebuildable derived table rather than serve a
    // forgotten body from a corrupt index. May throw -> caller's tx rolls back.
    db.exec(`DROP TABLE ${RECORD_INDEX_FTS_TABLE}`);
    return {
      existed: true,
      fts5: true,
      removed: 0,
      dropped: true,
      error: errorMessage(error),
    };
  }
}

/** Is a vector candidate visible when checked back against canonical? */
function vectorVisibility(record, tombstone, options = {}) {
  if (!record || typeof record !== 'object') return { visible: false, reason: 'missing' };
  if (tombstone) return { visible: false, reason: 'tombstone' };
  if (record.state !== 'active' && record.state !== 'provisional') {
    return { visible: false, reason: `state:${String(record.state)}` };
  }
  if (record.paused === true) return { visible: false, reason: 'paused' };
  if (typeof options.channelId === 'string' && record.scope !== options.channelId) {
    return { visible: false, reason: 'scope' };
  }
  if (options.nowMs !== undefined) {
    // Reuse the one shared hard time rule (validTo/expiresAt are <= now;
    // invalid time values fail closed). M15-07 BH-R6-5/R6-6.
    if (!dnmTimeValid(record, options.nowMs)) return { visible: false, reason: 'time' };
  }
  return { visible: true, reason: null };
}

/**
 * Vector-query guard for the sqlite-vec fallback: a vector hit is only a
 * candidate. BEFORE using it, re-read canonical by id and verify there is no
 * tombstone and the record is still active/provisional (and scope/paused/time
 * where provided). Works with ids or {recordId}/{id} candidate objects.
 *
 * There is no vector table in this project (M15-03 only detects sqlite-vec and
 * stays on FTS5 + keyword), so this is the contract the future vector path must
 * call; the fallback path needs nothing beyond recall/indexer's own filters.
 */
export function filterVectorCandidateIds(store, candidates = [], options = {}) {
  if (!store || typeof store.getRecord !== 'function') {
    throw new TypeError('filterVectorCandidateIds: store.getRecord is required');
  }
  const list = Array.isArray(candidates) ? candidates : [];
  let nowMs;
  let clockInvalid = false;
  if (options.now !== undefined) {
    try {
      nowMs = toEpochMs(options.now, 'now');
    } catch {
      // M15-07 BH-R6-6: an unreadable clock fails closed — it never turns the
      // validity checks off (recall returns UNAVAILABLE for the same clock).
      clockInvalid = true;
      nowMs = null;
    }
  } else {
    nowMs = Date.now();
  }
  const visible = [];
  const filtered = [];
  const seen = new Set();
  const channelId = typeof options.channelId === 'string' ? options.channelId : OWNER_DESK;
  let dnm;
  if (clockInvalid) {
    // Every candidate is filtered below with reason 'bad-time'; no DNM/time
    // evaluation with an ambient or fabricated clock is attempted.
    dnm = null;
  } else {
    try {
      dnm = loadDoNotMentionMatcher(store, {
        nowMs,
        sessionId: typeof options.sessionId === 'string' ? options.sessionId : '',
        channelId,
      });
    } catch {
      // Fail closed: an unreadable DoNotMention ledger must not let candidates
      // through any more than it can let recall/projection through.
      dnm = { blocksRecord: () => true };
    }
  }
  for (const candidate of list) {
    const recordId = typeof candidate === 'string'
      ? candidate
      : (candidate && typeof candidate === 'object'
        ? (candidate.recordId ?? candidate.id ?? null)
        : null);
    if (typeof recordId !== 'string' || recordId.length === 0 || seen.has(recordId)) continue;
    seen.add(recordId);
    if (clockInvalid) {
      filtered.push({ recordId, reason: 'bad-time' });
      continue;
    }
    let record;
    try {
      record = store.getRecord(recordId);
    } catch {
      record = null;
    }
    let tombstone = null;
    try {
      tombstone = typeof store.getTombstone === 'function' ? store.getTombstone(recordId) : null;
    } catch {
      tombstone = { synthetic: true };
    }
    const verdict = vectorVisibility(record, tombstone, {
      nowMs,
      channelId,
    });
    if (!verdict.visible) {
      filtered.push({ recordId, reason: verdict.reason });
    } else if (dnm && dnm.blocksRecord(record)) {
      // M15-07: DoNotMention is a hard filter on every surface, vector hits
      // included (scope / expiry / revocation handled by the shared matcher).
      filtered.push({ recordId, reason: 'do-not-mention' });
    } else {
      visible.push(recordId);
    }
  }
  return { ok: true, visible, filtered, checked: seen.size };
}

/**
 * Heuristic redaction for text that leaves the provider through an export.
 * Deterministic, no network, no external dependency.
 * @param {unknown} value
 * @returns {unknown}
 */
export function redactExportText(value) {
  if (typeof value !== 'string' || value.length === 0) return value;
  let text = value;
  // URLs first: keep origin+path, hide query/fragment material.
  text = text.replace(/https?:\/\/[^\s，。；;]+/gi, (raw) => {
    try {
      const url = new URL(raw);
      const tail = url.search || url.hash ? '?[redacted:url-query]' : '';
      return `${url.origin}${url.pathname}${tail}`;
    } catch {
      return '[redacted:url]';
    }
  });
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted:email]');
  text = text.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[redacted:phone]');
  text = text.replace(/\b(?:sk|ghp|gho|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{10,}\b/gi, '[redacted:token]');
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, '[redacted:token]');
  text = text.replace(
    /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret)\s*[:=]\s*[^\s,;，；]+/gi,
    '[redacted:secret]',
  );
  text = text.replace(/\b[A-Za-z0-9+/]{32,}={0,2}\b/g, '[redacted:token]');
  text = text.replace(/\b[A-Za-z]:\\[^\s，。；;]*/g, '[redacted:path]');
  text = text.replace(/(?:\/(?:Users|home|root)\/)[^\s，。；;]+/g, '[redacted:path]');
  text = text.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[redacted:ip]');
  return text;
}

// ---------------------------------------------------------------------------
// deletion_residual text matching (BH-R6-7)
// ---------------------------------------------------------------------------
//
// A substring scan of a whole receipt / audit row / meta entry produces
// false positives for legitimate short bodies ("a" occurs inside ids, sha256
// hex, meta keys like schema_version, enum notes...). Only real free-text
// values are scanned, identifier/hash/enum-keyed values are skipped, and an
// ASCII-alphanumeric body must occur as its own token (not inside an id/hash
// or an unrelated word).

const NON_BODY_KEYS = new Set([
  'id', 'ids', 'at', 'code', 'entry', 'deduped', 'replayed', 'state', 'status',
  'decision', 'kind', 'domain', 'sensitivity', 'verification', 'via', 'attestation',
  'origin', 'relation', 'scope', 'trigger', 'actor', 'objectType', 'severity',
  'digest', 'sha256', 'hash', 'revision', 'rev', 'version', 'method', 'source',
  'sourceKind', 'ownerId', 'sessionId', 'turnId', 'channelId',
]);

const OPAQUE_VALUE = /^(?:[0-9a-f]{16,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)$/i;

function isNonBodyKey(key) {
  if (typeof key !== 'string' || key.length === 0) return false;
  if (NON_BODY_KEYS.has(key)) return true;
  return /(?:Id|Ids|At|Version|Digest|Hash|Key|Keys|Type|Types)$/.test(key);
}

/** True when `body` occurs in free text as a real token (not inside an id/hash). */
function textCarriesBody(text, body) {
  if (typeof text !== 'string' || text.length === 0) return false;
  if (typeof body !== 'string' || body.length === 0) return false;
  if (/^[A-Za-z0-9_]+$/.test(body)) {
    const escaped = body.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(text);
  }
  return text.includes(body);
}

function valueCarriesBody(value, bodyTexts, key = '', depth = 0) {
  if (depth > 16 || value === null || value === undefined) return false;
  if (typeof value === 'string') {
    if (isNonBodyKey(key)) return false;
    if (OPAQUE_VALUE.test(value)) return false;
    return bodyTexts.some((body) => textCarriesBody(value, body));
  }
  if (typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    if (isNonBodyKey(key)) return false;
    return value.some((item) => valueCarriesBody(item, bodyTexts, key, depth + 1));
  }
  if (isNonBodyKey(key)) return false;
  for (const [childKey, childValue] of Object.entries(value)) {
    if (isNonBodyKey(childKey)) continue;
    if (valueCarriesBody(childValue, bodyTexts, childKey, depth + 1)) return true;
  }
  return false;
}

/** Receipt result_json: parse and scan only its non-id / non-hash string values. */
function receiptCarriesBody(resultJson, bodyTexts) {
  if (typeof resultJson !== 'string' || resultJson.length === 0) return false;
  let parsed;
  try {
    parsed = JSON.parse(resultJson);
  } catch {
    // Not JSON (should not happen) — scan it as plain prose, still token-aware.
    return bodyTexts.some((body) => textCarriesBody(resultJson, body));
  }
  if (typeof parsed === 'string') {
    return bodyTexts.some((body) => textCarriesBody(parsed, body));
  }
  return valueCarriesBody(parsed, bodyTexts);
}

/**
 * am_meta values are internal scalars (flags / versions / counters) or JSON
 * documents (sensitive cards). Plain scalars are never body text; JSON values
 * are scanned the same token-aware way as receipts (draft preview text is).
 */
function metaValueCarriesBody(value, bodyTexts) {
  if (typeof value !== 'string' || value.length === 0) return false;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return false; // flags/versions/counters: internal enum, not a prose field
  }
  if (typeof parsed === 'string') {
    return bodyTexts.some((body) => textCarriesBody(parsed, body));
  }
  return valueCarriesBody(parsed, bodyTexts);
}

/**
 * Measure deletion residual on the LIVE searchable surfaces.
 *
 * checks (all numeric, 0 = clean):
 *   canonical  - am_record must be forgotten + tombstoned + gist '' + herWords null
 *   fts        - no record_index_fts row for this id, and no row whose text
 *                contains one of bodyTexts
 *   vector     - the canonical tombstone guard still hides the id
 *   receipts   - am_idempotency.result_json rows containing bodyTexts
 *   audit      - am_audit rows (free-text note) containing bodyTexts
 *   meta       - am_meta values containing bodyTexts (sensitive card drafts etc.)
 *
 * bodyTexts is the ORIGINAL gist/herWords captured before the scrub. Without
 * it the text scans cannot run; `bodyScanned` says whether they did.
 */
export function measureDeletionResidual(store, recordId, options = {}) {
  if (!store || typeof store.getRecord !== 'function') {
    throw new TypeError('measureDeletionResidual: store.getRecord is required');
  }
  if (!isNonEmptyString(recordId)) throw new TypeError('measureDeletionResidual: recordId is required');
  const opts = isPlainObject(options) ? options : {};
  const db = resolveConnection(store);
  const bodyTexts = normalizeBodyTexts(opts.bodyTexts ?? opts.body);
  const completeScan = bodyTexts.length > 0;
  const previousScan = readDeletionResidualState(store, recordId);
  const record = store.getRecord(recordId);
  const tombstone = typeof store.getTombstone === 'function' ? store.getTombstone(recordId) : null;

  const checks = { canonical: 0, fts: 0, vector: 0, receipts: 0, audit: 0, meta: 0 };
  const scanned = { ftsRows: 0, receipts: 0, audits: 0, metaEntries: 0 };
  const errors = [];

  // canonical -------------------------------------------------------------
  if (record) {
    if (record.state !== 'forgotten') checks.canonical += 1;
    if (!tombstone) checks.canonical += 1;
    if ((record.gist ?? '') !== '') checks.canonical += 1;
    if (record.herWords !== null && record.herWords !== undefined && record.herWords !== '') {
      checks.canonical += 1;
    }
  }

  // FTS -------------------------------------------------------------------
  const fts = ftsState(db);
  if (fts.exists && fts.fts5) {
    try {
      const rows = db
        .prepare(`SELECT record_id AS recordId, gist, her_words AS herWords FROM ${RECORD_INDEX_FTS_TABLE}`)
        .all();
      scanned.ftsRows = rows.length;
      const hits = new Set();
      for (const row of rows) {
        if (row.recordId === recordId) hits.add(row.recordId ?? '__null__');
        if (bodyTexts.length > 0) {
          const haystack = `${row.gist ?? ''}\n${row.herWords ?? ''}`;
          if (bodyTexts.some((text) => textCarriesBody(haystack, text))) {
            hits.add(row.recordId ?? '__null__');
          }
        }
      }
      checks.fts = hits.size;
    } catch (error) {
      // Can't verify the derived FTS plane => fail closed (non-zero residual).
      checks.fts = 1;
      errors.push(`fts:${errorMessage(error)}`);
    }
  } else if (fts.exists && !fts.fts5) {
    errors.push('fts:not-fts5');
  }

  // vector guard -----------------------------------------------------------
  let nowMs;
  let clockInvalid = false;
  if (opts.now !== undefined) {
    try {
      nowMs = toEpochMs(opts.now, 'now');
    } catch {
      clockInvalid = true;
      nowMs = null;
    }
  } else {
    nowMs = Date.now();
  }
  // An unreadable clock fails closed: we cannot prove the record is hidden,
  // so report it as a possible residual instead of skipping validity checks.
  const verdict = clockInvalid
    ? { visible: true, reason: 'bad-time' }
    : vectorVisibility(record, tombstone, {
      nowMs,
      channelId: typeof opts.channelId === 'string' ? opts.channelId : undefined,
    });
  if (clockInvalid) errors.push('time:bad-time');
  checks.vector = verdict.visible ? 1 : 0;

  // text scans (only possible with the original body) ----------------------
  if (db && bodyTexts.length > 0) {
    try {
      const receiptRows = db
        .prepare('SELECT result_json AS resultJson FROM am_idempotency WHERE result_json IS NOT NULL')
        .all();
      scanned.receipts = receiptRows.length;
      let n = 0;
      for (const row of receiptRows) {
        if (receiptCarriesBody(row.resultJson, bodyTexts)) n += 1;
      }
      checks.receipts = n;
    } catch (error) {
      checks.receipts = 1;
      errors.push(`receipts:${errorMessage(error)}`);
    }
    try {
      const auditRows = db.prepare('SELECT * FROM am_audit').all();
      scanned.audits = auditRows.length;
      let n = 0;
      for (const row of auditRows) {
        // note is the only free-text audit column; ids / sha256 hashes /
        // enum action names are not body carriers (BH-R6-7).
        if (bodyTexts.some((body) => textCarriesBody(String(row.note ?? ''), body))) n += 1;
      }
      checks.audit = n;
    } catch (error) {
      checks.audit = 1;
      errors.push(`audit:${errorMessage(error)}`);
    }
    try {
      const metaRows = db.prepare('SELECT key, value FROM am_meta').all();
      scanned.metaEntries = metaRows.length;
      let n = 0;
      for (const row of metaRows) {
        if (metaValueCarriesBody(row.value, bodyTexts)) n += 1;
      }
      checks.meta = n;
    } catch (error) {
      checks.meta = 1;
      errors.push(`meta:${errorMessage(error)}`);
    }
  }

  const structuralResidual = Object.values(checks)
    .reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0);
  let residual;
  let residualStatus;
  if (completeScan) {
    residual = structuralResidual;
    residualStatus = residual === 0
      ? DELETION_RESIDUAL_STATUS.COMPLETE_SCAN_ZERO
      : DELETION_RESIDUAL_STATUS.COMPLETE_SCAN_RESIDUAL;
  } else if (structuralResidual > 0) {
    // A structural problem is still a real (nonzero) finding, but this was
    // not a body-text scan: callers must not read it as "complete scan zero".
    residual = structuralResidual;
    residualStatus = DELETION_RESIDUAL_STATUS.PARTIAL_SCAN_RESIDUAL;
  } else if (previousScan && previousScan.completeScan === true
      && typeof previousScan.residual === 'number' && previousScan.residual > 0) {
    // FM-08: the last complete scan left a nonzero residual and this retry has
    // no body text to rescan. Report the unresolved residual, never a false 0.
    residual = previousScan.residual;
    residualStatus = DELETION_RESIDUAL_STATUS.PREVIOUS_SCAN_RESIDUAL;
  } else {
    // No body basis and no recorded unresolved residual: this is explicitly
    // "unverified", not a verified clean zero.
    residual = null;
    residualStatus = DELETION_RESIDUAL_STATUS.UNVERIFIED_NO_BODY;
  }
  return {
    ok: true,
    recordId,
    residual,
    deletion_residual: residual,
    deletion_residual_status: residualStatus,
    deletionResidualStatus: residualStatus,
    completeScan,
    previousScan: previousScan === null ? null : {
      at: typeof previousScan.at === 'string' ? previousScan.at : null,
      completeScan: previousScan.completeScan === true,
      residual: typeof previousScan.residual === 'number' ? previousScan.residual : null,
      status: typeof previousScan.status === 'string' ? previousScan.status : null,
    },
    checks,
    scanned,
    bodyScanned: completeScan,
    bodyTextCount: bodyTexts.length,
    recordExists: Boolean(record),
    state: record ? record.state : null,
    tombstoned: Boolean(tombstone),
    fts: { table: fts.exists, fts5: fts.fts5, row: checks.fts > 0 },
    vector: {
      checked: true,
      visible: checks.vector > 0,
      reason: verdict.reason,
      // Filled by the service method when an indexer is injected.
      available: null,
      backend: null,
      fallback: 'fts5+keyword',
    },
    errors,
    note: DELETION_RESIDUAL_NOTE,
  };
}

// ---------------------------------------------------------------------------
// Backup rotation helpers
// ---------------------------------------------------------------------------

function normalizeKeep(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < 0) return null;
  return value;
}

function normalizeMaxAgeDays(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function listBackupCandidates(directory, prefix) {
  const entries = readdirSync(directory, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.startsWith(prefix)) continue;
    const full = path.join(directory, entry.name);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    out.push({ name: entry.name, file: full, mtimeMs: stat.mtimeMs, size: stat.size });
  }
  out.sort((left, right) => {
    if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
    return left.name < right.name ? 1 : left.name > right.name ? -1 : 0;
  });
  return out;
}

/**
 * Rotate backup / snapshot files by count + age. Only direct children whose
 * basename starts with `prefix` are considered; every other file is left
 * untouched. Newest mtime wins; ties break by name.
 *
 * @param {{directory:string, prefix?:string, keep?:number,
 *          maxAgeDays?:number|null, now?:unknown, dryRun?:boolean}} options
 */
export function rotateBackupFiles(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const directory = opts.directory;
  if (!isNonEmptyString(directory)) {
    return { ok: false, code: CLEANUP_CODES.INVALID, detail: 'directory is required', kept: [], removed: [] };
  }
  const prefix = typeof opts.prefix === 'string' && opts.prefix.length > 0 ? opts.prefix : BACKUP_PREFIX;
  const keep = normalizeKeep(opts.keep, BACKUP_KEEP_DEFAULT);
  if (keep === null) {
    return { ok: false, code: CLEANUP_CODES.INVALID, detail: 'keep must be a non-negative integer' };
  }
  const maxAgeDays = normalizeMaxAgeDays(opts.maxAgeDays, BACKUP_MAX_AGE_DAYS_DEFAULT);
  if (maxAgeDays === null) {
    return { ok: false, code: CLEANUP_CODES.INVALID, detail: 'maxAgeDays must be a non-negative number' };
  }
  if (!existsSync(directory)) {
    return { ok: false, code: CLEANUP_CODES.INVALID, detail: 'directory does not exist' };
  }
  let nowMs;
  try {
    nowMs = opts.now === undefined ? Date.now() : toEpochMs(opts.now, 'now');
  } catch (error) {
    return { ok: false, code: CLEANUP_CODES.INVALID, detail: errorMessage(error) };
  }
  let candidates;
  try {
    candidates = listBackupCandidates(directory, prefix);
  } catch (error) {
    return { ok: false, code: CLEANUP_CODES.UNAVAILABLE, detail: errorMessage(error) };
  }
  const kept = [];
  const removed = [];
  const retained = [];
  const maxAgeMs = maxAgeDays === null ? null : maxAgeDays * DAY_MS;
  for (let index = 0; index < candidates.length; index += 1) {
    const item = candidates[index];
    const withinCount = index < keep;
    const withinAge = maxAgeMs === null ? true : (nowMs - item.mtimeMs) <= maxAgeMs;
    if (withinCount && withinAge) {
      kept.push(item.name);
      retained.push(item);
      continue;
    }
    removed.push(item.name);
    if (opts.dryRun !== true) {
      try {
        unlinkSync(item.file);
      } catch (error) {
        return {
          ok: false,
          code: CLEANUP_CODES.UNAVAILABLE,
          detail: errorMessage(error),
          kept,
          removed,
          failed: item.name,
        };
      }
    }
  }
  return {
    ok: true,
    directory,
    prefix,
    keep,
    maxAgeDays,
    scanned: candidates.length,
    kept,
    removed,
    retained: retained.map((item) => ({ name: item.name, size: item.size, mtimeMs: item.mtimeMs })),
    dryRun: opts.dryRun === true,
  };
}

function compactTime(iso) {
  return iso.replace(/[-:.]/g, '').replace('Z', 'Z');
}

function currentIso(nowOption) {
  if (nowOption === undefined) return new Date().toISOString();
  const value = typeof nowOption === 'function' ? nowOption() : nowOption;
  return toIsoTime(value ?? new Date(), 'now');
}

function defaultAuthorized(opts, request) {
  try {
    if (typeof opts.isEnabled === 'function' && !opts.isEnabled()) return false;
    if (typeof opts.authorize === 'function') {
      const verdict = opts.authorize(request);
      if (verdict && typeof verdict.then === 'function') return false;
      if (verdict === true) return true;
      return Boolean(verdict && typeof verdict === 'object' && verdict.allowed === true);
    }
    const sessionId = request?.sessionId;
    if (!isNonEmptyString(sessionId)) return false;
    const context = isPlainObject(request?.context) ? request.context : {};
    const channelId = context.channelId ?? request?.channelId;
    return channelId === OWNER_DESK;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// createCleanupService
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   store: object,
 *   indexer?: object|null,
 *   now?: unknown | (() => unknown),
 *   newId?: (prefix: string) => string,
 *   authorize?: (request: unknown) => unknown,
 *   isEnabled?: () => boolean,
 *   policyVersion?: string,
 *   visibilityProbe?: (recordId: string, bodyTexts: string[]) => boolean|number,
 *   backupDirectory?: string,
 *   backupKeep?: number,
 *   backupMaxAgeDays?: number,
 * }} options
 */
export function createCleanupService(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const store = opts.store;
  const required = ['getRecord', 'findRecords', 'getTombstone'];
  if (!store || typeof store !== 'object' || required.some((method) => typeof store[method] !== 'function')) {
    throw new TypeError(`createCleanupService: store port with ${required.join('/')} is required`);
  }
  if (opts.indexer !== undefined && opts.indexer !== null) {
    if (typeof opts.indexer !== 'object' || typeof opts.indexer.search !== 'function') {
      throw new TypeError('createCleanupService: indexer must expose search() when provided');
    }
  }
  if (opts.authorize !== undefined && typeof opts.authorize !== 'function') {
    throw new TypeError('createCleanupService: authorize must be a function');
  }
  if (opts.isEnabled !== undefined && typeof opts.isEnabled !== 'function') {
    throw new TypeError('createCleanupService: isEnabled must be a function');
  }
  if (opts.visibilityProbe !== undefined && typeof opts.visibilityProbe !== 'function') {
    throw new TypeError('createCleanupService: visibilityProbe must be a function');
  }
  const indexer = opts.indexer ?? null;
  const policyVersion = opts.policyVersion ?? POLICY_VERSION;
  const visibilityProbe = opts.visibilityProbe ?? null;

  function authorized(request) {
    return defaultAuthorized(opts, request);
  }

  function denied() {
    return { ok: false, code: CLEANUP_CODES.NOT_OWNER, detail: 'cleanup export/backup is owner:desk only' };
  }

  function vectorInfo() {
    if (indexer && typeof indexer.detectVectorSupport === 'function') {
      try {
        const info = indexer.detectVectorSupport();
        return { ...info, fallback: 'fts5+keyword' };
      } catch {
        // fall through to the static fallback description
      }
    }
    const db = resolveConnection(store);
    if (db) {
      try {
        const row = db.prepare('SELECT vec_version() AS version').get();
        if (row) {
          return {
            available: true,
            engine: 'sqlite-vec',
            version: row.version,
            backend: 'sqlite-vec+fts5',
            fallback: 'fts5+keyword',
          };
        }
      } catch {
        // no extension loaded — this is the expected local node:sqlite case
      }
    }
    return {
      available: false,
      engine: 'sqlite-vec',
      reason: 'sqlite-vec is not available on this node:sqlite connection; FTS5 + keyword fallback is active',
      backend: 'fts5+keyword',
      fallback: 'fts5+keyword',
    };
  }

  /**
   * Compute deletion_residual and optionally probe live read surfaces.
   * input: recordId or {recordId, bodyTexts|body, now?, channelId?, sessionId?}
   * extra: {bodyTexts?, now?, channelId?, sessionId?, probe?}
   */
  function deletionResidual(input, extra = {}) {
    const req = typeof input === 'string' ? { recordId: input } : (isPlainObject(input) ? input : {});
    const recordId = req.recordId ?? req.id;
    const bodyTexts = normalizeBodyTexts(
      req.bodyTexts ?? req.body ?? extra.bodyTexts ?? extra.body,
    );
    const report = measureDeletionResidual(store, recordId, {
      bodyTexts,
      now: req.now ?? extra.now,
      channelId: req.channelId ?? extra.channelId,
    });
    const checks = { ...report.checks };
    const baseResidual = Number.isFinite(report.residual) ? report.residual : null;

    // Live FTS5/keyword candidate probe (indexer.search re-applies canonical
    // hard filters itself; a hit for this id would be a real leak).
    if (indexer && bodyTexts.length > 0) {
      try {
        const nowIso = currentIso(req.now ?? extra.now ?? opts.now);
        const out = indexer.search(bodyTexts.join(' '), {
          limit: 100,
          now: nowIso,
          channelId: req.channelId ?? 'owner:desk',
          sessionId: req.sessionId ?? '',
        });
        const hits = Array.isArray(out?.hits) ? out.hits : [];
        checks.indexSearch = hits.filter((hit) => hit && hit.recordId === recordId).length;
      } catch (error) {
        checks.indexSearch = 1;
        report.errors = [...(report.errors ?? []), `indexSearch:${errorMessage(error)}`];
      }
    }

    // Optional live read/recall probe supplied by the host (e.g. recall.read
    // returns truthy or recall.recall yields a hit for the forgotten id).
    const probe = typeof extra.probe === 'function' ? extra.probe : visibilityProbe;
    if (typeof probe === 'function') {
      try {
        const verdict = probe(recordId, bodyTexts);
        checks.visibility = verdict ? 1 : 0;
      } catch {
        checks.visibility = 1;
      }
    }

    const probeSum = Object.values(checks).reduce(
      (sum, value) => sum + (Number.isFinite(value) ? value : 0),
      0,
    );
    const extraProbes = (Number.isFinite(checks.indexSearch) ? checks.indexSearch : 0)
      + (Number.isFinite(checks.visibility) ? checks.visibility : 0);
    let residual;
    let residualStatus;
    if (report.bodyScanned === true) {
      residual = probeSum;
      residualStatus = residual === 0
        ? DELETION_RESIDUAL_STATUS.COMPLETE_SCAN_ZERO
        : DELETION_RESIDUAL_STATUS.COMPLETE_SCAN_RESIDUAL;
    } else if (baseResidual !== null) {
      residual = baseResidual + extraProbes;
      residualStatus = report.deletion_residual_status === DELETION_RESIDUAL_STATUS.PREVIOUS_SCAN_RESIDUAL
        && extraProbes === 0
        ? DELETION_RESIDUAL_STATUS.PREVIOUS_SCAN_RESIDUAL
        : DELETION_RESIDUAL_STATUS.PARTIAL_SCAN_RESIDUAL;
    } else if (extraProbes > 0) {
      residual = extraProbes;
      residualStatus = DELETION_RESIDUAL_STATUS.PARTIAL_SCAN_RESIDUAL;
    } else {
      residual = null;
      residualStatus = report.deletion_residual_status ?? DELETION_RESIDUAL_STATUS.UNVERIFIED_NO_BODY;
    }
    const support = vectorInfo();
    return {
      ...report,
      checks,
      residual,
      deletion_residual: residual,
      deletion_residual_status: residualStatus,
      deletionResidualStatus: residualStatus,
      completeScan: report.bodyScanned === true,
      vector: {
        ...report.vector,
        available: support.available === true,
        backend: support.backend ?? support.engine ?? null,
        fallback: support.fallback ?? 'fts5+keyword',
        support,
      },
      probed: {
        indexSearch: indexer !== null && bodyTexts.length > 0 ? true : false,
        visibility: typeof probe === 'function',
      },
    };
  }

  function filterVectorCandidates(candidates = [], request = {}) {
    const req = isPlainObject(request) ? { ...request } : {};
    if (req.now === undefined) req.now = currentIso(opts.now);
    const out = filterVectorCandidateIds(store, candidates, req);
    return { ...out, vector: vectorInfo() };
  }

  /**
   * Explicit repair for DBs that were forgotten before M2-03 existed: scrub
   * any body left on state=forgotten rows and remove their FTS rows. Does not
   * add tombstones/audit (the state is already forgotten). Idempotent.
   */
  function scrubLegacyForgotten(request = {}) {
    const req = isPlainObject(request) ? request : {};
    const at = req.at === undefined ? currentIso(opts.now) : toIsoTime(req.at, 'at');
    const rows = store.findRecords({ state: 'forgotten' });
    const scrubbed = [];
    let ftsRemoved = 0;
    let ftsDropped = false;
    const transaction = typeof store.transaction === 'function' ? (fn) => store.transaction(fn) : (fn) => fn();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || typeof row.id !== 'string') continue;
      transaction(() => {
        const fresh = store.getRecord(row.id);
        if (!fresh || fresh.state !== 'forgotten') return;
        const bodyLeft = (fresh.gist ?? '') !== '' || (fresh.herWords ?? null) !== null;
        if (bodyLeft) {
          store.updateRecord(row.id, { gist: '', herWords: null, updatedAt: at });
          scrubbed.push(row.id);
        }
        const out = removeRecordFromFts(store, row.id);
        ftsRemoved += out.removed;
        if (out.dropped) ftsDropped = true;
      });
    }
    return {
      ok: true,
      scanned: Array.isArray(rows) ? rows.length : 0,
      scrubbed,
      scrubbedCount: scrubbed.length,
      ftsRemoved,
      ftsDropped,
    };
  }

  // ---- export -------------------------------------------------------------

  function exportRecord(record, { redact }) {
    const sensitive = typeof record.sensitivity === 'string' && record.sensitivity !== 'none';
    const mask = (value) => {
      if (!redact) return value;
      if (sensitive) return REDACTED_SENSITIVE;
      return redactExportText(value);
    };
    const out = {
      id: record.id,
      kind: record.kind,
      entry: record.entry,
      domain: record.domain,
      state: record.state,
      confidence: record.confidence,
      importance: record.importance,
      curiosityState: record.curiosityState,
      sensitivity: record.sensitivity,
      paused: record.paused === true,
      pinned: record.pinned === true,
      validFrom: record.validFrom,
      validTo: record.validTo,
      expiresAt: record.expiresAt,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      gist: record.gist === undefined ? undefined : mask(record.gist),
      herWords: record.herWords === undefined || record.herWords === null
        ? record.herWords
        : mask(record.herWords),
      anchorKind: record.anchorKind ?? null,
      ownerConfirmed: record.ownerConfirmed === true,
      reviewAt: record.reviewAt ?? null,
      fromQuestionId: record.fromQuestionId ?? null,
      supersedes: record.supersedes ?? null,
      supersededBy: record.supersededBy ?? null,
    };
    if (record.anchorSourceRef !== undefined && record.anchorSourceRef !== null) {
      out.anchorSourceRef = mask(record.anchorSourceRef);
    }
    if (redact) out.redacted = true;
    return out;
  }

  /**
   * Owner-authorized, redacted export. Only non-forgotten, non-tombstoned
   * records. `redact: false` is an explicit owner-only full export (still
   * requires owner:desk); the default is redacted.
   *
   * @param {{sessionId:string, context?:object, channelId?:string,
   *          recordIds?:string[], redact?:boolean}} request
   */
  function exportData(request = {}) {
    const req = isPlainObject(request) ? request : {};
    if (!authorized(req)) return { ...denied(), records: [], count: 0 };
    try {
      const redact = req.redact !== false;
      const channelId = req.channelId ?? req.context?.channelId ?? OWNER_DESK;
      const nowIso = currentIso(req.now ?? opts.now);
      const nowMs = toEpochMs(nowIso, 'now');
      // M15-07: export is one of the hard-filtered read paths. Reuse the one
      // shared DoNotMention matcher (scope / expiry / revocation) so a "别提"
      // term can never leave through an export either.
      let dnm = null;
      try {
        dnm = loadDoNotMentionMatcher(store, {
          nowMs,
          sessionId: typeof req.sessionId === 'string' ? req.sessionId : '',
          channelId,
        });
      } catch (error) {
        // Fail closed: an unreadable DoNotMention ledger must block the export
        // rather than export a record the DNM filter would otherwise hide.
        return {
          ok: false,
          code: CLEANUP_CODES.UNAVAILABLE,
          detail: `do-not-mention lookup failed: ${errorMessage(error)}`,
          records: [],
          count: 0,
        };
      }
      const wanted = Array.isArray(req.recordIds)
        ? new Set(req.recordIds.filter((id) => typeof id === 'string'))
        : null;
      const rows = store.findRecords({});
      const records = [];
      let omitted = 0;
      let omittedDoNotMention = 0;
      let omittedScope = 0;
      for (const record of Array.isArray(rows) ? rows : []) {
        if (!record || typeof record.id !== 'string') continue;
        if (wanted && !wanted.has(record.id)) continue;
        let tombstone = null;
        try {
          tombstone = typeof store.getTombstone === 'function' ? store.getTombstone(record.id) : null;
        } catch {
          tombstone = null;
        }
        if (record.state === 'forgotten' || tombstone) {
          omitted += 1;
          continue;
        }
        if (record.scope !== undefined && record.scope !== channelId) {
          omittedScope += 1;
          continue;
        }
        if (dnm && dnm.blocksRecord(record)) {
          omittedDoNotMention += 1;
          continue;
        }
        records.push(exportRecord(record, { redact }));
      }
      records.sort((left, right) => {
        const a = left.createdAt ?? '';
        const b = right.createdAt ?? '';
        if (a !== b) return a < b ? 1 : -1;
        return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
      });
      return {
        ok: true,
        format: EXPORT_FORMAT,
        exportedAt: nowIso,
        redacted: redact,
        policyVersion,
        counts: {
          records: records.length,
          omittedForgotten: omitted,
          omittedDoNotMention,
          omittedScope,
        },
        records,
      };
    } catch (error) {
      return {
        ok: false,
        code: CLEANUP_CODES.UNAVAILABLE,
        detail: errorMessage(error),
        records: [],
        count: 0,
      };
    }
  }

  // ---- backup -------------------------------------------------------------

  function backupBase(request) {
    return isPlainObject(request) ? request : {};
  }

  function listBackups(request = {}) {
    const req = backupBase(request);
    const directory = req.directory ?? opts.backupDirectory;
    if (!isNonEmptyString(directory)) {
      return { ok: false, code: CLEANUP_CODES.INVALID, detail: 'directory is required', backups: [] };
    }
    if (!existsSync(directory)) {
      return { ok: true, directory, backups: [] };
    }
    const prefix = typeof req.prefix === 'string' && req.prefix.length > 0 ? req.prefix : BACKUP_PREFIX;
    try {
      const backups = listBackupCandidates(directory, prefix).map((item) => ({
        name: item.name,
        path: item.file,
        size: item.size,
        mtimeMs: item.mtimeMs,
      }));
      return { ok: true, directory, prefix, backups };
    } catch (error) {
      return { ok: false, code: CLEANUP_CODES.UNAVAILABLE, detail: errorMessage(error), backups: [] };
    }
  }

  function rotateBackups(request = {}) {
    const req = backupBase(request);
    if (!authorized(req)) return { ...denied(), kept: [], removed: [] };
    const directory = req.directory ?? opts.backupDirectory;
    let rotatedNow = req.now ?? opts.now;
    if (typeof rotatedNow === 'function') rotatedNow = rotatedNow();
    return rotateBackupFiles({
      directory,
      prefix: req.prefix,
      keep: req.keep ?? opts.backupKeep,
      maxAgeDays: req.maxAgeDays ?? opts.backupMaxAgeDays,
      now: rotatedNow,
      dryRun: req.dryRun === true,
    });
  }

  /**
   * Create a consistent SQLite backup (VACUUM INTO) and optionally rotate the
   * directory by retention. Requires owner authorization.
   *
   * request: {sessionId, context?, directory?, keep?, maxAgeDays?, rotate?}
   */
  function createBackup(request = {}) {
    const req = backupBase(request);
    if (!authorized(req)) return { ...denied(), file: null };
    const directory = req.directory ?? opts.backupDirectory;
    if (!isNonEmptyString(directory)) {
      return { ok: false, code: CLEANUP_CODES.INVALID, detail: 'directory is required', file: null };
    }
    const db = resolveConnection(store);
    if (!db) {
      return { ok: false, code: CLEANUP_CODES.UNAVAILABLE, detail: 'raw sqlite connection is unavailable', file: null };
    }
    let at;
    try {
      at = currentIso(req.now ?? opts.now);
    } catch (error) {
      return { ok: false, code: CLEANUP_CODES.INVALID, detail: errorMessage(error), file: null };
    }
    try {
      mkdirSync(directory, { recursive: true });
    } catch (error) {
      return { ok: false, code: CLEANUP_CODES.UNAVAILABLE, detail: errorMessage(error), file: null };
    }
    const stamp = compactTime(at);
    let name = `${BACKUP_PREFIX}${stamp}.sqlite`;
    let target = path.join(directory, name);
    let seq = 0;
    while (existsSync(target)) {
      seq += 1;
      name = `${BACKUP_PREFIX}${stamp}-${seq}.sqlite`;
      target = path.join(directory, name);
    }
    try {
      db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
      const stat = statSync(target);
      const bytes = readFileSync(target);
      const digest = sha256(bytes);
      let rotation = null;
      if (req.rotate !== false) {
        rotation = rotateBackupFiles({
          directory,
          prefix: req.prefix,
          keep: req.keep ?? opts.backupKeep,
          maxAgeDays: req.maxAgeDays ?? opts.backupMaxAgeDays,
          now: at,
        });
      }
      return {
        ok: true,
        file: target,
        name,
        bytes: stat.size,
        sha256: digest,
        at,
        rotation,
      };
    } catch (error) {
      try {
        if (existsSync(target)) unlinkSync(target);
      } catch {
        // best effort cleanup of a partial backup
      }
      return { ok: false, code: CLEANUP_CODES.UNAVAILABLE, detail: errorMessage(error), file: null };
    }
  }

  return Object.freeze({
    deletionResidual,
    measureDeletionResidual: (recordId, request) => deletionResidual(recordId, request),
    filterVectorCandidates,
    scrubLegacyForgotten,
    exportData,
    exportRecords: exportData,
    listBackups,
    rotateBackups,
    createBackup,
  });
}
