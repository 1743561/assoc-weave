/**
 * FM-03 — event-ID-addressed durable ledger for fish project()/ingest().
 *
 * fish 1.3.5's memory-provider replay writes memory-sync.json right after
 * `await handle.project(event)` (no result check) and never persists a cursor
 * for ingest(). The provider therefore has to make the event durable BEFORE
 * the call resolves:
 *
 *   - a new event is one SQLite transaction: ledger row + provisional
 *     episodic MemoryRecord (+ audit). Both commit together or neither does.
 *   - the event ID is the ledger primary key. Replaying it with the same
 *     payload returns the stored record link and writes NOTHING (no duplicate
 *     record, no text rewrite, no extra audit).
 *   - the same event ID with a different payload is a STALE conflict; it must
 *     never overwrite the first event.
 *   - a persistence failure is thrown by the caller (handle.project), so the
 *     upstream replay loop never reaches its cursor write. The caller's
 *     retry after restart resumes from the same event ID and is deduped.
 *
 * Legacy default: the projected record is a normal provisional episodic `curiosity` record,
 * so recall/read/projection (and the rebuildable FTS index) work through the
 * ordinary owner:desk path; no new recall surface is invented. The ledger
 * keeps the raw event text/provenance in the provider's own database, which
 * is what "rebuild from our own library" needs.
 *
 * P0 subjectiveEncoding opt-in instead commits a hash receipt without the
 * event text or a MemoryRecord. The current Fish context remains the source
 * for voluntary appraisal. No historical receipt is promoted on replay.
 *
 * Only events fish actually hands to project()/ingest() are stored. Nothing
 * here reads fish's events.jsonl or backfills pre-existing events, so an
 * already-migrated old memory is never replayed as a new event.
 *
 * Storage: one fm_meta row per event, key `event_ledger.v1:<eventId>`. fm_meta
 * is already part of the canonical snapshot/transfer (transfer.* is the only
 * excluded prefix) and of clear/restore, so the ledger travels with the
 * library across a backend transfer without adding a 17th canonical table
 * (design v1.1 caps the physical schema at 16 fm_* tables).
 */

import { createHash, randomUUID } from 'node:crypto';
import { newCuriosityRecord } from '../core/lifecycle.mjs';
import { MemoryRuleError } from '../core/errors.mjs';
import { stableStringify } from '../core/idempotency.mjs';
import { toIsoTime } from '../core/time.mjs';
import { POLICY_VERSION } from '../core/constants.mjs';
import { classifySensitivity, sensitivityForRecord } from './sensitive-card.mjs';

export const EVENT_LEDGER_STATUS = Object.freeze({
  PERSISTED: 'persisted',
  REPLAYED: 'replayed',
  SKIPPED: 'skipped',
});

export const EVENT_LEDGER_REASONS = Object.freeze({
  MISSING_EVENT_ID: 'missing-event-id',
  EMPTY_TEXT: 'empty-text',
  NO_MESSAGES: 'no-messages',
});

export const EVENT_LEDGER_AUDIT = Object.freeze({
  PROJECTED: 'event_projected',
  INGESTED: 'event_ingested',
});

export const EVENT_LEDGER_META_PREFIX = 'event_ledger.v1:';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

function nullableString(value) {
  return typeof value === 'string' ? value : null;
}

function normalizeRefs(value) {
  if (!Array.isArray(value)) return [];
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return [];
  }
}

function textOfMessage(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  const joined = content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
  if (joined.length > 0) return joined;
  return typeof message?.text === 'string' ? message.text : '';
}

/**
 * @param {{
 *   repository?: object,
 *   store?: object,
 *   now?: Function | unknown,
 *   newId?: (prefix: string) => string,
 *   policyVersion?: string,
 *   sensitiveCards?: object,
 *   subjectiveEncoding?: boolean,
 * }} [options]
 */
export function createEventLedgerService(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const repository = opts.repository ?? opts.store;
  for (const method of ['transaction', 'getMeta', 'setMeta', 'listMeta', 'insertRecord']) {
    if (!repository || typeof repository[method] !== 'function') {
      throw new MemoryRuleError(
        'INVALID',
        `createEventLedgerService: store must expose ${method}()`,
      );
    }
  }
  const nowOption = opts.now;
  const idFactory = opts.newId ?? ((prefix) => `${prefix}_${randomUUID()}`);
  const policyVersion = opts.policyVersion ?? POLICY_VERSION;
  const hasAudit = typeof repository.insertAudit === 'function';
  // BH2 (FM-03): sensitive event text must go through the pending-card gate,
  // never straight into a recallable record.
  const sensitiveCards = opts.sensitiveCards ?? null;
  const subjectiveEncoding = opts.subjectiveEncoding === true;

  function nowIso() {
    const value = typeof nowOption === 'function' ? nowOption() : (nowOption ?? new Date());
    return toIsoTime(value, 'now');
  }

  function nextId(prefix) {
    const id = idFactory(prefix);
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw new MemoryRuleError('INVALID', `newId(${JSON.stringify(prefix)}) returned an empty id`);
    }
    return id;
  }

  function skipped(reason) {
    return {
      ok: true,
      stored: false,
      replayed: false,
      skipped: true,
      status: EVENT_LEDGER_STATUS.SKIPPED,
      reason,
      retry: false,
    };
  }

  function replayResult(existing) {
    const pending = existing.status === 'pending_sensitive'
      || (existing.recordId === null && typeof existing.cardId === 'string');
    return {
      ok: true,
      stored: true,
      replayed: true,
      skipped: false,
      status: pending ? 'pending_sensitive' : EVENT_LEDGER_STATUS.REPLAYED,
      eventId: existing.eventId,
      recordId: existing.recordId ?? null,
      method: existing.method,
      retry: false,
      ...(existing.encoding === 'subjective-receipt'
        ? { encoding: existing.encoding, retainedContent: false } : {}),
      ...(pending
        ? {
          pending: true,
          pendingSensitive: true,
          cardId: existing.cardId ?? null,
          sensitivity: existing.sensitivity ?? null,
        }
        : {}),
    };
  }

  function conflict(existing, method) {
    const error = new MemoryRuleError(
      'STALE',
      `event ${JSON.stringify(existing.eventId)} was already persisted with a different payload/method (${existing.method}); refusing to rewrite it`,
    );
    error.retry = false;
    return error;
  }

  function ledgerKey(eventId) {
    return `${EVENT_LEDGER_META_PREFIX}${eventId}`;
  }

  function readLedger(eventId) {
    const raw = repository.getMeta(ledgerKey(eventId));
    if (raw === null || raw === undefined) return null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // fall through
    }
    const error = new MemoryRuleError(
      'UNAVAILABLE',
      `event ledger entry ${JSON.stringify(eventId)} is unreadable`,
    );
    error.retry = true;
    throw error;
  }

  function listLedger() {
    const out = [];
    const meta = repository.listMeta();
    for (const [key, value] of Object.entries(meta ?? {})) {
      if (!key.startsWith(EVENT_LEDGER_META_PREFIX)) continue;
      try {
        const parsed = JSON.parse(value);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed);
      } catch {
        // an unreadable row is not a usable ledger entry
      }
    }
    out.sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt))
      || String(left.eventId).localeCompare(String(right.eventId)));
    return out;
  }

  /**
   * Persist one event. `scope` is derived by the Session-Gate-authorized
   * handle from the gate binding (never from a caller-supplied owner).
   */
  function accept(input, scope = {}) {
    const method = input.method === 'ingest' ? 'ingest' : 'project';
    const eventId = typeof input.eventId === 'string' ? input.eventId : '';
    if (eventId.trim().length === 0) return skipped(EVENT_LEDGER_REASONS.MISSING_EVENT_ID);
    const text = typeof input.text === 'string' ? input.text : '';
    if (text.trim().length === 0) return skipped(EVENT_LEDGER_REASONS.EMPTY_TEXT);

    const sessionId = typeof scope.sessionId === 'string' ? scope.sessionId : '';
    const channelId = typeof scope.channelId === 'string' ? scope.channelId : '';
    const ownerId = typeof scope.ownerId === 'string' ? scope.ownerId : '';
    if (sessionId.length === 0 || channelId.length === 0 || ownerId.length === 0) {
      // The handle has already authorized; a missing scope is a wiring bug,
      // not a skippable event. Throw so the upstream cursor is not advanced.
      const error = new MemoryRuleError('UNAVAILABLE', 'event ledger scope is missing');
      error.retry = true;
      throw error;
    }
    const classification = subjectiveEncoding ? null : classifySensitivity({ herWords: text });

    const kind = nullableString(input.kind);
    const occurredAt = nullableString(input.occurredAt);
    const title = nullableString(input.title);
    const refs = normalizeRefs(input.refs);
    const source = typeof input.source === 'string'
      ? input.source
      : (input.source === undefined || input.source === null ? null : JSON.stringify(input.source));
    const speakerId = nullableString(input.speakerId);
    const payload = {
      method, eventId, ownerId, sessionId, channelId, kind, occurredAt, title,
      text, refs, source, speakerId,
    };
    let payloadHash;
    try {
      payloadHash = sha256Text(stableStringify(payload));
    } catch (cause) {
      const error = new MemoryRuleError(
        'INVALID',
        `event ${JSON.stringify(eventId)} payload is not JSON-compatible`,
        { cause },
      );
      error.retry = false;
      throw error;
    }

    const result = repository.transaction(() => {
      const existing = readLedger(eventId);
      if (existing) {
        if (existing.method !== method || existing.payloadHash !== payloadHash) {
          throw conflict(existing, method);
        }
        return replayResult(existing);
      }

      const createdAt = nowIso();
      const textHash = sha256Text(text);
      // P0 experiment: the Fish already has its current conversational
      // context. Receipt durability is not memory encoding. Persist only a
      // receipt before acknowledging the upstream cursor; do not retain a
      // second copy of an unchosen utterance (including sensitive text),
      // stage a consent card, index it, or invent a curiosity appraisal.
      // The existing explicit write/appraisal and anchor gates remain the
      // ONLY routes to long-term memory. Old receipts are never rewritten.
      if (subjectiveEncoding) {
        const ledgerRow = {
          eventId, method, ownerId, sessionId, channelId,
          textHash, payloadHash, recordId: null, status: 'persisted',
          encoding: 'subjective-receipt', createdAt,
        };
        repository.setMeta(ledgerKey(eventId), JSON.stringify(ledgerRow));
        if (hasAudit) {
          repository.insertAudit({
            id: nextId('audit'), at: createdAt, actor: 'provider',
            action: method === 'project' ? EVENT_LEDGER_AUDIT.PROJECTED : EVENT_LEDGER_AUDIT.INGESTED,
            objectType: 'fm_event_ledger', objectId: eventId,
            beforeHash: null, afterHash: payloadHash, policyVersion,
            note: 'receipt-only; no automatic memory encoding',
          });
        }
        return {
          ok: true, stored: true, replayed: false, skipped: false,
          status: EVENT_LEDGER_STATUS.PERSISTED, eventId, recordId: null,
          method, retry: false, encoding: 'subjective-receipt', retainedContent: false,
        };
      }
      if (classification.sensitive) {
        if (!sensitiveCards || typeof sensitiveCards.stageSensitive !== 'function') {
          const missing = new MemoryRuleError(
            'UNAVAILABLE',
            'sensitive event requires the sensitive-card write gate',
          );
          missing.retry = true;
          throw missing;
        }
        const sensitivity = sensitivityForRecord(classification.categories);
        const staged = sensitiveCards.stageSensitive({
          opKey: `event-ledger:${method}:${eventId}`,
          entry: 'curiosity',
          curious: true,
          decision: 'commit',
          herWords: text,
          candidate: { kind: 'episodic', gist: text },
          eventProjection: true,
          eventId,
          sensitivity,
          ownerId,
          sessionId,
        }, 'curiosity');
        if (!staged || staged.ok !== true || typeof staged.cardId !== 'string') {
          const failed = new MemoryRuleError(
            'UNAVAILABLE',
            `sensitive event could not be staged for owner review: ${staged?.code ?? 'UNKNOWN'}`,
          );
          failed.retry = true;
          throw failed;
        }
        // The ledger never keeps a second raw-text copy for a pending
        // sensitive event: the only text copy is the owner-only pending card
        // (TTL-bounded, scrubbed by expireCard), identified by cardId.
        const ledgerRow = {
          eventId,
          method,
          ownerId,
          sessionId,
          channelId,
          kind,
          occurredAt,
          title: null,
          text: null,
          textHash,
          sensitivity,
          cardId: staged.cardId,
          refs,
          source,
          speakerId,
          payloadHash,
          recordId: null,
          status: 'pending_sensitive',
          createdAt,
        };
        repository.setMeta(ledgerKey(eventId), JSON.stringify(ledgerRow));
        if (hasAudit) {
          repository.insertAudit({
            id: nextId('audit'),
            at: createdAt,
            actor: 'provider',
            action: method === 'project' ? EVENT_LEDGER_AUDIT.PROJECTED : EVENT_LEDGER_AUDIT.INGESTED,
            objectType: 'fm_event_ledger',
            objectId: eventId,
            beforeHash: null,
            afterHash: payloadHash,
            policyVersion,
            note: `card=${staged.cardId};kind=${kind ?? ''};sensitive=1`,
          });
        }
        return {
          ok: true,
          stored: true,
          pending: true,
          pendingSensitive: true,
          replayed: false,
          skipped: false,
          sensitivity,
          cardId: staged.cardId,
          status: 'pending_sensitive',
          eventId,
          recordId: null,
          method,
          retry: false,
        };
      }

      const recordId = nextId('record');
      const record = newCuriosityRecord({
        id: recordId,
        now: createdAt,
        gist: text,
        herWords: text,
        domain: 'world',
        policyVersion,
      });
      // newCuriosityRecord carries evidenceIds for the write-service path;
      // fm_record_evidence is a join table, there is no evidenceIds column.
      delete record.evidenceIds;
      repository.insertRecord(record);
      const ledgerRow = {
        eventId,
        method,
        ownerId,
        sessionId,
        channelId,
        kind,
        occurredAt,
        title,
        text,
        textHash,
        refs,
        source,
        speakerId,
        payloadHash,
        recordId,
        status: 'persisted',
        createdAt,
      };
      repository.setMeta(ledgerKey(eventId), JSON.stringify(ledgerRow));
      if (hasAudit) {
        repository.insertAudit({
          id: nextId('audit'),
          at: createdAt,
          actor: 'provider',
          action: method === 'project' ? EVENT_LEDGER_AUDIT.PROJECTED : EVENT_LEDGER_AUDIT.INGESTED,
          objectType: 'fm_event_ledger',
          objectId: eventId,
          beforeHash: null,
          afterHash: payloadHash,
          policyVersion,
          note: `record=${recordId};kind=${kind ?? ''};source=${source ?? ''}`,
        });
      }
      return {
        ok: true,
        stored: true,
        replayed: false,
        skipped: false,
        status: EVENT_LEDGER_STATUS.PERSISTED,
        eventId,
        recordId,
        method,
        retry: false,
      };
    });
    // Volatile capture is strictly post-commit and never performed for a
    // replay. A buffer failure cannot invalidate the durable receipt or
    // cause an upstream replay to reintroduce expired text.
    if (result.encoding === 'subjective-receipt' && !result.replayed && typeof scope.captureShortTerm === 'function') {
      let buffered = false;
      try { buffered = scope.captureShortTerm({eventId, method, kind, occurredAt: input.occurredAt, text, source, sessionId, channelId}) === true; }
      catch { /* receipt is committed, volatile buffer is best effort */ }
      return {...result, buffered};
    }
    return result;
  }

  /**
   * fish's project(event) shape: { eventId, refs, kind, occurredAt, text,
   * title, source, speakerId }. Only the Session-Gate-authorized handle calls
   * this with a scope taken from the gate.
   */
  function acceptProject(args = {}, scope = {}) {
    if (!isPlainObject(args)) return skipped(EVENT_LEDGER_REASONS.MISSING_EVENT_ID);
    return accept({
      method: 'project',
      eventId: args.eventId,
      text: args.text,
      kind: args.kind,
      occurredAt: args.occurredAt,
      title: args.title,
      refs: args.refs,
      source: args.source,
      speakerId: args.speakerId,
    }, scope);
  }

  /**
   * fish's ingest({ batchId, messages:[{id, role, content:[{type:'text'}]}] })
   * shape. Each user message is its own idempotent event (message.id is the
   * event ID; ingest has no upstream cursor). A batch is processed in order;
   * each message has its own transaction, so a mid-batch failure leaves the
   * already-committed messages persisted and the retry dedupes them.
   */
  function acceptIngest(args = {}, scope = {}) {
    const messages = isPlainObject(args) && Array.isArray(args.messages) ? args.messages : [];
    let accepted = 0;
    let persistedCount = 0;
    let replayedCount = 0;
    let skippedCount = 0;
    const events = [];
    for (const message of messages) {
      if (!message || message.role !== 'user') continue;
      accepted += 1;
      const eventId = typeof message.id === 'string' ? message.id : '';
      if (eventId.trim().length === 0) {
        skippedCount += 1;
        events.push({ ok: true, stored: false, replayed: false, skipped: true,
          status: EVENT_LEDGER_STATUS.SKIPPED, reason: EVENT_LEDGER_REASONS.MISSING_EVENT_ID,
          retry: false });
        continue;
      }
      const text = textOfMessage(message);
      if (text.trim().length === 0) {
        skippedCount += 1;
        events.push({ ok: true, stored: false, replayed: false, skipped: true,
          eventId, status: EVENT_LEDGER_STATUS.SKIPPED, reason: EVENT_LEDGER_REASONS.EMPTY_TEXT,
          retry: false });
        continue;
      }
      const result = accept({
        method: 'ingest',
        eventId,
        text,
        kind: 'message',
        occurredAt: null,
        title: null,
        refs: [],
        source: 'ingest',
        speakerId: null,
      }, scope);
      events.push(result);
      if (result.replayed === true) replayedCount += 1;
      else if (result.status === EVENT_LEDGER_STATUS.PERSISTED || result.status === 'pending_sensitive') {
        persistedCount += 1;
      }
      else skippedCount += 1;
    }
    return {
      ok: true,
      accepted,
      stored: persistedCount + replayedCount > 0,
      storedCount: persistedCount + replayedCount,
      persistedCount,
      replayedCount,
      skippedCount,
      status: persistedCount > 0
        ? EVENT_LEDGER_STATUS.PERSISTED
        : (replayedCount > 0 ? EVENT_LEDGER_STATUS.REPLAYED
          : (accepted === 0 ? EVENT_LEDGER_STATUS.SKIPPED : EVENT_LEDGER_STATUS.SKIPPED)),
      events,
      retry: false,
    };
  }

  return {
    acceptProject,
    acceptIngest,
    get: (eventId) => readLedger(eventId),
    find: (filter = {}) => {
      const wanted = isPlainObject(filter) ? filter : {};
      return listLedger().filter((entry) => Object.entries(wanted)
        .every(([key, value]) => value === undefined || entry[key] === value));
    },
  };
}

/**
 * BH3 (FM-03): forget() must remove the event ledger's raw-text copy in the
 * SAME transaction as the record/tombstone scrub. Scan fm_meta for ledger
 * entries linked to this recordId (covers project() and ingest() alike) and
 * drop their body fields, keeping only locator/digest fields (eventId,
 * payloadHash, textHash, recordId, ...). Old rows get textHash computed so
 * their identity is still verifiable without the text.
 * @returns {number} number of ledger rows scrubbed
 */
export function scrubEventLedgerTextForRecord(store, recordId) {
  if (
    !store
    || typeof store.listMeta !== 'function'
    || typeof store.setMeta !== 'function'
    || typeof recordId !== 'string'
    || recordId.length === 0
  ) return 0;
  let scrubbed = 0;
  const meta = store.listMeta() ?? {};
  for (const [key, value] of Object.entries(meta)) {
    if (!key.startsWith(EVENT_LEDGER_META_PREFIX)) continue;
    let entry;
    try {
      entry = JSON.parse(value);
    } catch {
      continue;
    }
    if (!entry || entry.recordId !== recordId) continue;
    const hasText = typeof entry.text === 'string' && entry.text.length > 0;
    const hasTitle = typeof entry.title === 'string' && entry.title.length > 0;
    const hasPreview = entry.preview !== undefined && entry.preview !== null;
    if (!hasText && !hasTitle && !hasPreview) continue;
    const cleaned = {
      ...entry,
      ...(hasText && typeof entry.textHash !== 'string'
        ? { textHash: sha256Text(entry.text) }
        : {}),
      text: null,
      title: null,
    };
    delete cleaned.preview;
    store.setMeta(key, JSON.stringify(cleaned));
    scrubbed += 1;
  }
  return scrubbed;
}
