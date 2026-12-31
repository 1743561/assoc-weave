/**
 * M15-07 — DoNotMention read-side hard-filter core (single source of truth).
 *
 * Design v1.1 §3.1 / §5.4:
 *   `am_do_not_mention` is first-class data. It hard-filters every READ
 *   surface — `read`, `recall`, Context Projection (and one-step
 *   association / callback / index candidates) — before relevance, mode or
 *   callback budgeting. It never deletes a record: revoking or letting an
 *   entry expire restores visibility; `forget` is a separate operation.
 *
 * Semantics (unchanged from M1-05 / M15-05, now shared by every path):
 *   - active: state is absent or `active`; `revokedAt` is falsy.
 *   - `expiresAt` is a bound: at or before `nowMs` the entry is inactive. An
 *     unparseable expiresAt stays active (fail closed: the filter still
 *     applies); a missing bound means "until revoked".
 *   - scope: `*` / `all` / `global`, the channel (`owner:desk` or
 *     `channel:owner:desk`), the session (`<id>` or `session:<id>`), or the
 *     bare word `session` (applies to any bound session). A scope naming a
 *     different session/channel does not apply here.
 *   - target: `{kind:'record', ref}` matches by record id; `{kind:'term',
 *     ref}` matches normalized gist/herWords (records) and
 *     text/herWords/gap.missing (questions). Target may be an already-parsed
 *     object (Repository rows) or the JSON string (raw SQLite rows).
 *   - source (`owner` / `her` / `safety`) does not narrow applicability: all
 *     active entries filter. It is carried for audit / explanation only.
 *
 * The module is read-only and has no store dependency except the optional
 * convenience `loadDoNotMentionFilter(store, ...)` which only calls
 * `store.findDoNotMentions({})`.
 */

import { toEpochMs } from '../core/time.mjs';

export function normalizeDnmText(value) {
  return typeof value === 'string' ? value.normalize('NFKC').toLowerCase() : '';
}

/**
 * Does a DoNotMention scope cover the caller's session/channel?
 * Mirrors the M1-05 recall implementation exactly (case-insensitive).
 */
export function scopeApplies(scope, sessionId, channelId) {
  if (typeof scope !== 'string') return false;
  const value = scope.trim().toLowerCase();
  if (value.length === 0) return false;
  if (value === '*' || value === 'all' || value === 'global') return true;
  const channel = typeof channelId === 'string' ? channelId.toLowerCase() : '';
  const session = typeof sessionId === 'string' ? sessionId.toLowerCase() : '';
  if (channel && value === channel) return true;
  if (channel && value === `channel:${channel}`) return true;
  if (value === 'session') return true;
  if (session && (value === session || value === `session:${session}`)) return true;
  return false;
}

/** Parse a repository row's target (object or JSON string); null if invalid. */
export function parseDoNotMentionTarget(raw) {
  let target = raw;
  if (typeof target === 'string') {
    try {
      target = JSON.parse(target);
    } catch {
      return null;
    }
  }
  if (!target || typeof target !== 'object') return null;
  if (target.kind === 'record' && typeof target.ref === 'string' && target.ref.length > 0) {
    return { kind: 'record', ref: target.ref };
  }
  if (target.kind === 'term' && typeof target.ref === 'string') {
    const term = normalizeDnmText(target.ref).trim();
    if (term.length > 0) return { kind: 'term', ref: term };
  }
  return null;
}

function parseExpiry(value) {
  if (value === null || value === undefined || value === '') return null;
  try {
    return toEpochMs(value);
  } catch {
    // Fail closed: an unreadable expiry keeps the entry active, so the
    // filter continues to apply until a valid expiry or an explicit revoke.
    return null;
  }
}

/**
 * Filter rows down to currently active DoNotMention entries.
 * - state absent or 'active' (any other state, incl. revoked, is inactive)
 * - revokedAt falsy
 * - expiresAt absent/null or strictly in the future
 * `nowMs === null` is treated conservatively (entries remain active), never
 * as "expiry filtering is off".
 */
export function activeDoNotMentions(rows, nowMs) {
  const active = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    if (row.state !== undefined && row.state !== 'active') continue;
    if (row.revokedAt) continue;
    if (row.expiresAt !== null && row.expiresAt !== undefined) {
      const expiresAt = parseExpiry(row.expiresAt);
      if (expiresAt !== null && nowMs !== null && expiresAt <= nowMs) continue;
    }
    active.push(row);
  }
  return active;
}

function collectStringValues(value, out, seen, depth) {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (value === null || typeof value !== 'object' || depth > 12) return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectStringValues(item, out, seen, depth + 1);
  } else {
    for (const item of Object.values(value)) collectStringValues(item, out, seen, depth + 1);
  }
  seen.delete(value);
}

/**
 * M15-07 review fix: `recall` returns the whole hydrated question / hit
 * record, not just the clue fields. A term living only in a secondary text
 * field (question.whyNow / gap.known / gap.guesses, record.anchorSourceRef,
 * etc.) must still count as a DNM hit. We therefore match every string value
 * that would be serialized back to the caller (ids/enums included — a
 * privacy filter may over-hide, it must not under-hide).
 */
export function dnmTextHaystack(value) {
  const out = [];
  collectStringValues(value, out, new WeakSet(), 0);
  return normalizeDnmText(out.join(' '));
}

export function recordDnmHaystack(record) {
  return dnmTextHaystack(record);
}

export function questionDnmHaystack(question) {
  return dnmTextHaystack(question);
}

/**
 * Build the hard filter from already-active DoNotMention rows.
 * Entries whose scope does not cover this session/channel do not apply.
 * The returned matcher is pure data (sets/terms) and can be reused for the
 * whole projection of one turn.
 */
export function makeDoNotMentionMatcher(entries, { sessionId, channelId } = {}) {
  const recordIds = new Set();
  const terms = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry !== 'object') continue;
    if (!scopeApplies(entry.scope, sessionId, channelId)) continue;
    const target = parseDoNotMentionTarget(entry.target);
    if (target === null) continue;
    if (target.kind === 'record') recordIds.add(target.ref);
    else if (target.kind === 'term') terms.push(target.ref);
  }
  const blocksText = (text) => {
    if (terms.length === 0) return false;
    const haystack = normalizeDnmText(text);
    if (haystack.length === 0) return false;
    return terms.some((term) => haystack.includes(term));
  };
  return {
    applies: recordIds.size > 0 || terms.length > 0,
    recordCount: recordIds.size,
    termCount: terms.length,
    blocksRecordId(id) {
      return recordIds.has(id);
    },
    blocksText(text) {
      return blocksText(text);
    },
    blocksRecord(record) {
      if (!record || typeof record !== 'object') return false;
      if (recordIds.has(record.id)) return true;
      if (terms.length === 0) return false;
      return blocksText(recordDnmHaystack(record));
    },
    blocksQuestion(question) {
      if (!question || typeof question !== 'object') return false;
      if (typeof question.id === 'string' && recordIds.has(question.id)) return true;
      if (terms.length === 0) return false;
      return blocksText(questionDnmHaystack(question));
    },
  };
}

/** Empty matcher — used when a store exposes no DoNotMention rows. */
export function emptyDoNotMentionMatcher() {
  return makeDoNotMentionMatcher([], {});
}

/**
 * Convenience: read a Repository-compatible store's DoNotMention rows and
 * return the active + scope-applicable matcher for one read context.
 * Only reads `store.findDoNotMentions({})`; never writes.
 */
export function loadDoNotMentionMatcher(store, { nowMs, sessionId, channelId }) {
  const rows = store && typeof store.findDoNotMentions === 'function'
    ? store.findDoNotMentions({})
    : [];
  if (rows && typeof rows.then === 'function') {
    throw new TypeError('DoNotMention lookup must be synchronous');
  }
  if (!Array.isArray(rows)) {
    throw new TypeError('DoNotMention lookup must return an array');
  }
  return makeDoNotMentionMatcher(activeDoNotMentions(rows, nowMs), { sessionId, channelId });
}

// ---------------------------------------------------------------------------
// Record visibility helpers shared by recall / projection / association.
// ---------------------------------------------------------------------------

/**
 * Parse a record time field for the hard filter. Missing (null / '') is
 * "no bound", but an unparseable value is INVALID and fails the record
 * closed (round3 R3-F2: an unreadable now must not turn expiry filtering off).
 */
export function dnmTimeField(value) {
  if (value === null || value === undefined || value === '') {
    return { present: false, ms: null, invalid: false };
  }
  try {
    return { present: true, ms: toEpochMs(value), invalid: false };
  } catch {
    return { present: true, ms: null, invalid: true };
  }
}

/** validFrom / validTo / expiresAt check; an unreadable clock hides all. */
export function dnmTimeValid(record, nowMs) {
  if (nowMs === null) return false;
  const validFrom = dnmTimeField(record.validFrom);
  if (validFrom.invalid) return false;
  if (validFrom.present && validFrom.ms > nowMs) return false;
  const validTo = dnmTimeField(record.validTo);
  if (validTo.invalid) return false;
  if (validTo.present && validTo.ms <= nowMs) return false;
  const expiresAt = dnmTimeField(record.expiresAt);
  if (expiresAt.invalid) return false;
  if (expiresAt.present && expiresAt.ms <= nowMs) return false;
  return true;
}

/**
 * The shared hard record filter (state / paused / record scope / time /
 * DoNotMention). Tombstone is store-backed and checked by the caller.
 * recall-service, Context Projection and association all call this exact
 * function so scope / expiry / revocation semantics cannot drift.
 */
export function passesHardFilters(record, { channelId, nowMs, dnm }) {
  if (!record || typeof record !== 'object') return false;
  if (typeof record.id !== 'string' || record.id.length === 0) return false;
  if (record.state !== 'active' && record.state !== 'provisional') return false;
  if (record.paused === true) return false;
  const scope = record.scope === undefined ? 'owner:desk' : record.scope;
  if (scope !== channelId) return false;
  if (!dnmTimeValid(record, nowMs)) return false;
  if (dnm && dnm.blocksRecord(record)) return false;
  return true;
}
