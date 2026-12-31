/**
 * X-06 #3 — read-only rebuildable materialized views:
 * RelationshipState / FeelingNote / ConcernState (architecture §3.1).
 *
 * Pure, deterministic, no I/O, no clock, no writes. Every view is derived from
 * canonical rows passed by the caller; nothing is persisted and there is no
 * independent write entry. Fields that have no canonical structured source
 * (tone / boundaries / mood / topic) stay null/[] — never invented.
 */

export const DERIVED_VIEWS_VERSION = 'associative-memory-derived-views.v1';

const EXCLUDED_RECORD_STATES = new Set(['forgotten', 'retracted', 'superseded', 'expired']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function requireArray(value, name) {
  if (!Array.isArray(value)) throw new TypeError(`${name}: expected an array`);
  return value;
}

function sortUniqueIds(ids) {
  return [...new Set(ids.filter(nonEmptyString))].sort();
}

function usableRecord(record) {
  return isPlainObject(record)
    && nonEmptyString(record.id)
    && !EXCLUDED_RECORD_STATES.has(record.state);
}

function timestampOf(...values) {
  for (const value of values) {
    if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return value;
  }
  return null;
}

function laterTimestamp(left, right) {
  if (left === null) return right;
  if (right === null) return left;
  return Date.parse(right) > Date.parse(left) ? right : left;
}

/**
 * RelationshipState: preferenceTags[], tone, boundaries[], sourceRecordIds[],
 * refreshedAt. Source = canonical records in domain 'shared' and/or anchor
 * preference records (anchorKind === 'preference'), excluding
 * forgotten/retracted/superseded/expired. tone/boundaries have no canonical
 * structured source here, so they are null/[] rather than fabricated.
 */
export function deriveRelationshipState(records, options = {}) {
  requireArray(records, 'records');
  const opts = isPlainObject(options) ? options : {};
  const sources = records.filter((record) => usableRecord(record)
    && (record.domain === 'shared'
      || record.anchorKind === 'preference'
      || record.anchor_kind === 'preference'));
  const tags = new Set();
  for (const record of sources) {
    if (record.domain === 'shared') tags.add('shared');
    if (record.anchorKind === 'preference' || record.anchor_kind === 'preference') tags.add('preference');
  }
  return Object.freeze({
    schema: DERIVED_VIEWS_VERSION,
    view: 'RelationshipState',
    readOnly: true,
    preferenceTags: Object.freeze([...tags].sort()),
    tone: null,
    boundaries: Object.freeze([]),
    sourceRecordIds: Object.freeze(sortUniqueIds(sources.map((record) => record.id))),
    refreshedAt: typeof opts.refreshedAt === 'string' ? opts.refreshedAt : null,
  });
}

/**
 * FeelingNote: mood, herWords, sourceRecordIds[], updatedAt. Source = canonical
 * episodic records in domain shared/self (excluding excluded states). herWords
 * is copied verbatim from the most recent source record; no source => null.
 * mood has no canonical structured source, so it stays null.
 */
export function deriveFeelingNote(records) {
  requireArray(records, 'records');
  const sources = records.filter((record) => usableRecord(record)
    && record.kind === 'episodic'
    && (record.domain === 'shared' || record.domain === 'self'));
  if (sources.length === 0) {
    return Object.freeze({
      schema: DERIVED_VIEWS_VERSION,
      view: 'FeelingNote',
      readOnly: true,
      mood: null,
      herWords: null,
      sourceRecordIds: Object.freeze([]),
      updatedAt: null,
    });
  }
  let latest = null;
  let latestAt = null;
  for (const record of sources) {
    const at = timestampOf(record.updatedAt, record.createdAt, record.validFrom);
    if (
      latest === null
      || (at !== null && (latestAt === null || Date.parse(at) > Date.parse(latestAt)))
      || (at !== null && latestAt !== null && Date.parse(at) === Date.parse(latestAt)
        && String(record.id) > String(latest.id))
    ) {
      latest = record;
      latestAt = at;
    }
  }
  return Object.freeze({
    schema: DERIVED_VIEWS_VERSION,
    view: 'FeelingNote',
    readOnly: true,
    mood: null,
    herWords: typeof latest.herWords === 'string' ? latest.herWords : null,
    sourceRecordIds: Object.freeze(sortUniqueIds(sources.map((record) => record.id))),
    updatedAt: latestAt,
  });
}

/**
 * ConcernState: topic, openQuestionIds[], contradictionIds[], updatedAt.
 * Source = canonical questions in state open/parked + contradictions in state
 * open. topic has no canonical structured source, so it stays null.
 */
export function deriveConcernState(questions, contradictions) {
  requireArray(questions, 'questions');
  requireArray(contradictions, 'contradictions');
  const openQuestions = questions.filter((question) => isPlainObject(question)
    && nonEmptyString(question.id)
    && (question.state === 'open' || question.state === 'parked'));
  const openContradictions = contradictions.filter((contradiction) => isPlainObject(contradiction)
    && nonEmptyString(contradiction.id)
    && contradiction.state === 'open');
  let updatedAt = null;
  for (const row of [...openQuestions, ...openContradictions]) {
    updatedAt = laterTimestamp(updatedAt, timestampOf(row.updatedAt, row.createdAt, row.detectedAt, row.detected_at));
  }
  return Object.freeze({
    schema: DERIVED_VIEWS_VERSION,
    view: 'ConcernState',
    readOnly: true,
    topic: null,
    openQuestionIds: Object.freeze(sortUniqueIds(openQuestions.map((row) => row.id))),
    contradictionIds: Object.freeze(sortUniqueIds(openContradictions.map((row) => row.id))),
    updatedAt,
  });
}

/**
 * Rebuild all three read-only views from canonical rows in one call. Deterministic:
 * the same canonical rows produce the same views; nothing is written.
 */
export function rebuildDerivedViews(input = {}, options = {}) {
  const rows = isPlainObject(input) ? input : {};
  const records = Array.isArray(rows.records) ? rows.records : [];
  const questions = Array.isArray(rows.questions) ? rows.questions : [];
  const contradictions = Array.isArray(rows.contradictions) ? rows.contradictions : [];
  const opts = isPlainObject(options) ? options : {};
  return Object.freeze({
    schema: DERIVED_VIEWS_VERSION,
    readOnly: true,
    rebuiltAt: typeof opts.rebuiltAt === 'string' ? opts.rebuiltAt : null,
    relationshipState: deriveRelationshipState(records, { refreshedAt: opts.rebuiltAt ?? null }),
    feelingNote: deriveFeelingNote(records),
    concernState: deriveConcernState(questions, contradictions),
  });
}
