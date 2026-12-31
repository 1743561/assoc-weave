/**
 * M15-05 — Association Engine + UnderstandingNote (turn-scope only).
 *
 * 依据 design v1.1 §3.1 / §4.4 / §6, architecture §4.D / §6 / §7:
 *   - `associate(opKey, cue, limit)` does a ONE-STEP expansion from the cue
 *     (or an explicitly supplied source record) and returns at most TWO
 *     AssociationCandidate objects. A candidate is turn-scope: it lives only
 *     in this module's in-memory per-session/per-turn state, is cleared when
 *     the next turn starts (or resetSession), and NEVER becomes a canonical
 *     row. Generating candidates never writes a MemoryRecord, never touches a
 *     record, never creates/strengthens an AssociationEdge and never writes
 *     am_idempotency.
 *   - Candidate fields follow design §3.1: cue, sourceMemoryId?, targetMemoryId?,
 *     targetConcept?, relation (one of the six schema values), why (her-voice
 *     draft), score (0..1, ordering only), status, expiresAt. Initial status is
 *     `suggested`; the design's other states are `mentioned` (she said it),
 *     `followed` (she pursued it), `searched` (she really checked) and
 *     `dropped` (gate or stale). With no wall-clock expiry the turn boundary
 *     is the expiry: candidates are cleared, expiresAt stays null.
 *   - The "值不值得说" gate is NOT the write gate: task turns have callback
 *     allowance 0; mixed/companion allow at most 1 spoken candidate per turn
 *     (projection.callbackAllowance). `associate` reports this allowance in
 *     `gate`, and record_understanding enforces it (a blocked candidate is
 *     marked `dropped` and returns BUDGET) together with same-turn dedupe
 *     (seen target records are not offered again in the same turn).
 *     Saying a candidate does not write a long-term MemoryRecord/edge.
 *   - `record_understanding` only writes this turn's UnderstandingNote and
 *     used-association trace in memory (notes + usedAssociationIds /
 *     usedEdgeIds). Claims are layered memory / lookup / association. No
 *     long-term row, no Touch, no audit, no idempotency row.
 *   - Candidate status can also be advanced with markCandidate
 *     (suggested → mentioned/followed/searched/dropped; non-dropped can
 *     progress to followed/searched and finally dropped). This is the seam
 *     future begin_inquiry / record_evidence callers use to mark `searched`.
 *
 * Provider wiring: the association service is shared by the provider so the
 * M15-05 write-service can resolve `associationCandidateId`; the handle gates
 * every entry and owns the authoritative turn/session scope in memory.
 *
 * No new table: AssociationCandidate and UnderstandingNote exist only in this
 * module's turn-state object. The only long-term AssociationEdge is written
 * by the M15-05 hook inside write-service.appraiseAndCommit when a candidate
 * passes the curiosity write gate and both endpoints are real MemoryRecords
 * (why = herWords), or strengthened by a successful self_recall touch.
 *
 * @typedef {object} AssociationServiceOptions
 * @property {object} store Repository-compatible store (read + edge lookup).
 * @property {Function|unknown} [now] provider clock (fixed in tests).
 * @property {(prefix: string) => string} [newId] id factory.
 * @property {string} [policyVersion]
 */

import { randomUUID } from 'node:crypto';
import { toEpochMs } from '../core/time.mjs';
import { stableStringify } from '../core/idempotency.mjs';
import { MemoryRuleError } from '../core/errors.mjs';
import { callbackAllowance, normalizeMode } from './projection.mjs';
import { extractCueTerms } from './recall-service.mjs';
import {
  activeDoNotMentions,
  loadDoNotMentionMatcher,
  makeDoNotMentionMatcher,
} from './dnm.mjs';

export const ASSOCIATION_RELATIONS = Object.freeze([
  'thematic',
  'entity',
  'temporal',
  'causal',
  'contrast',
  'affective',
]);

export const ASSOCIATION_CANDIDATE_STATUS = Object.freeze({
  SUGGESTED: 'suggested',
  MENTIONED: 'mentioned',
  FOLLOWED: 'followed',
  SEARCHED: 'searched',
  DROPPED: 'dropped',
});

export const ASSOCIATION_CLAIM_LAYERS = Object.freeze(['memory', 'lookup', 'association']);
export const ASSOCIATION_DEFAULT_LIMIT = 2;
export const ASSOCIATION_MAX_CANDIDATES = 2;

export const ASSOCIATION_METHODS = Object.freeze({
  ASSOCIATE: 'associate',
  RECORD_UNDERSTANDING: 'record_understanding',
});

export const ASSOCIATION_CODES = Object.freeze({
  INVALID: 'INVALID',
  STALE: 'STALE',
  BUDGET: 'BUDGET',
  UNAVAILABLE: 'UNAVAILABLE',
});

/** Allowed candidate-status transitions (suggested is the initial state). */
const CANDIDATE_TRANSITIONS = Object.freeze({
  suggested: Object.freeze(['mentioned', 'followed', 'searched', 'dropped']),
  mentioned: Object.freeze(['followed', 'searched', 'dropped']),
  followed: Object.freeze(['searched', 'dropped']),
  searched: Object.freeze(['dropped']),
  dropped: Object.freeze([]),
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function normalizeStringList(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  if (raw.some((item) => typeof item !== 'string')) return null;
  return [...raw];
}

function normalizeLimit(raw) {
  if (raw === undefined || raw === null) return ASSOCIATION_DEFAULT_LIMIT;
  if (!Number.isInteger(raw) || raw < 0) return null;
  return Math.min(raw, ASSOCIATION_MAX_CANDIDATES);
}

function normalizeText(value) {
  return typeof value === 'string' ? value.normalize('NFKC').toLowerCase() : '';
}

/** Owner/session together are the association turn-state namespace. */
function ownerKeyOf(ownerId) {
  return isNonEmptyString(ownerId) ? ownerId : '';
}

function turnScopeKey(ownerId, sessionId) {
  return JSON.stringify([ownerKeyOf(ownerId), sessionId]);
}

/** Only a strict design mode may set the turn's callback allowance. */
function explicitModeOf(mode) {
  if (typeof mode !== 'string') return null;
  const normalized = mode.trim().toLowerCase();
  return normalized === 'companion' || normalized === 'task' || normalized === 'mixed'
    ? normalized
    : null;
}

function recordHaystack(record) {
  return `${normalizeText(record?.gist)} ${normalizeText(record?.herWords)}`;
}

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

function invalid(reason) {
  return { ok: false, code: ASSOCIATION_CODES.INVALID, reason };
}

function stale(reason = 'OPKEY_CONFLICT') {
  return { ok: false, code: ASSOCIATION_CODES.STALE, reason };
}

/**
 * @param {AssociationServiceOptions} [options]
 */
export function createAssociationService(options = {}) {
  const opts = options ?? {};
  const store = opts.store ?? opts.repository;
  if (store === null || typeof store !== 'object') {
    throw new MemoryRuleError(
      'INVALID',
      'createAssociationService: store port is required',
    );
  }
  if (opts.newId !== undefined && typeof opts.newId !== 'function') {
    throw new MemoryRuleError('INVALID', 'createAssociationService: newId must be a function');
  }
  const nowOption = opts.now;
  const idFactory = opts.newId ?? ((prefix) => `${prefix}_${randomUUID()}`);
  const policyVersion = opts.policyVersion ?? null;

  /** sessionKey -> turn state. The values never leave this closure/process. */
  const sessions = new Map();

  function nowIso() {
    const raw = typeof nowOption === 'function' ? nowOption() : (nowOption ?? new Date());
    return new Date(toEpochMs(raw, 'now')).toISOString();
  }

  function nextId(prefix) {
    const id = idFactory(prefix);
    if (!isNonEmptyString(id)) {
      throw new MemoryRuleError('INVALID', `newId(${JSON.stringify(prefix)}) returned an empty id`);
    }
    return id;
  }

  function sessionKeyOf(sessionId) {
    return isNonEmptyString(sessionId) ? sessionId : '';
  }

  /**
   * M15-07 review fix: when both are present the gate-validated context
   * channel wins over a caller-supplied top-level channelId. The provider
   * handle also overwrites channelId with owner:desk on its association
   * entries, so a forged top-level value cannot weaken channel-scope DNM.
   */
  function channelIdOf(request) {
    if (isNonEmptyString(request?.context?.channelId)) return request.context.channelId;
    return isNonEmptyString(request?.channelId) ? request.channelId : 'owner:desk';
  }

  function newState(ownerId, sessionId, turnId, mode) {
    return {
      ownerId: ownerKeyOf(ownerId),
      sessionId: sessionKeyOf(sessionId),
      turnId: turnId ?? null,
      mode: explicitModeOf(mode),
      candidates: new Map(),
      candidateOrder: [],
      notes: [],
      usedAssociationIds: new Set(),
      usedEdgeIds: new Set(),
      callbackUsed: 0,
      seenTargetIds: new Set(),
      operations: new Map(),
    };
  }

  /**
   * M15-07: the current DoNotMention matcher for one turn context.
   * Returns null only when the store has no DoNotMention read port (small
   * test fakes). A read error is NOT swallowed: callers that wrap this in
   * their own try/catch fail closed (UNAVAILABLE / null), never leak.
   */
  function dnmForContext(sessionId, channelId) {
    if (typeof store.findDoNotMentions !== 'function') return null;
    const nowMs = toEpochMs(nowIso(), 'now');
    return loadDoNotMentionMatcher(store, {
      nowMs,
      sessionId,
      channelId: isNonEmptyString(channelId) ? channelId : 'owner:desk',
    });
  }

  /**
   * A candidate is hidden if either endpoint is record-targeted, if any text
   * it carries matches a blocked term, or if an endpoint record currently
   * matches a term target (edge.why does not necessarily quote the gist).
   */
  /**
   * M2-03: a canonical endpoint that is gone / tombstoned / no longer
   * active-provisional must not be readable through a turn-scope candidate,
   * note or any lookup — the turn state is an in-memory cache, not a second
   * truth source. A missing store port (small fakes) is not evidence of a
   * tombstone; a throwing lookup fails closed.
   */
  function endpointIsLive(id) {
    if (typeof id !== 'string' || id.length === 0) return true;
    try {
      if (typeof store.getTombstone === 'function' && store.getTombstone(id)) return false;
      if (typeof store.getRecord === 'function') {
        const record = store.getRecord(id);
        // A sourceId may be an evidence id, a candidate id, or another
        // non-record reference: absence of a record is NOT a tombstone. Only
        // an existing record whose state is no longer live counts as gone.
        if (record && record.state !== 'active' && record.state !== 'provisional') return false;
      }
    } catch {
      return false;
    }
    return true;
  }

  function candidateHasDeadEndpoint(candidate) {
    if (!candidate) return false;
    return !endpointIsLive(candidate.sourceMemoryId) || !endpointIsLive(candidate.targetMemoryId);
  }

  function candidateBlocked(candidate, dnm) {
    if (!candidate) return false;
    // Canonical tombstone/state wins regardless of whether a DNM matcher is
    // available (forget after a candidate was drafted must hide it).
    if (candidateHasDeadEndpoint(candidate)) return true;
    if (!dnm) return false;
    for (const id of [candidate.sourceMemoryId, candidate.targetMemoryId]) {
      if (typeof id !== 'string' || id.length === 0) continue;
      if (dnm.blocksRecordId(id)) return true;
    }
    if (dnm.blocksText(`${candidate.why ?? ''} ${candidate.targetConcept ?? ''}`)) return true;
    for (const id of [candidate.sourceMemoryId, candidate.targetMemoryId]) {
      if (typeof id !== 'string' || id.length === 0) continue;
      let record = null;
      try {
        record = typeof store.getRecord === 'function' ? store.getRecord(id) : null;
      } catch {
        record = null;
      }
      if (record && dnm.blocksRecord(record)) return true;
    }
    return false;
  }

  function visibleCandidatesOf(state, dnm) {
    const list = state.candidateOrder
      .map((id) => state.candidates.get(id))
      .filter((candidate) => candidate && !candidateBlocked(candidate, dnm));
    return list;
  }

  function noteBlocked(note, state, dnm) {
    if (!note) return false;
    const candidate = state.candidates.get(note.candidateId);
    if (candidate && candidateBlocked(candidate, dnm)) return true;
    for (const id of Array.isArray(note.sourceIds) ? note.sourceIds : []) {
      if (!endpointIsLive(id)) return true;
    }
    for (const claim of Array.isArray(note.claims) ? note.claims : []) {
      for (const id of Array.isArray(claim?.sourceIds) ? claim.sourceIds : []) {
        if (!endpointIsLive(id)) return true;
      }
    }
    if (!dnm) return false;
    for (const id of Array.isArray(note.sourceIds) ? note.sourceIds : []) {
      if (typeof id === 'string' && dnm.blocksRecordId(id)) return true;
    }
    for (const claim of Array.isArray(note.claims) ? note.claims : []) {
      for (const id of Array.isArray(claim?.sourceIds) ? claim.sourceIds : []) {
        if (typeof id === 'string' && dnm.blocksRecordId(id)) return true;
      }
    }
    const claimText = Array.isArray(note.claims)
      ? note.claims.map((claim) => `${claim?.text ?? ''} ${(claim?.sourceIds ?? []).join(' ')}`).join(' ')
      : '';
    return dnm.blocksText(`${note.herWords ?? ''} ${note.uncertainty ?? ''} ${claimText}`);
  }

  /**
   * Scope one request to its turn state. Omitting turnId keeps the current
   * state for that session; a different turnId starts a fresh (old cleared)
   * turn. Omitting sessionId uses the anonymous default session.
   */
  function ensureState(request) {
    const owner = ownerKeyOf(request.ownerId);
    const session = sessionKeyOf(request.sessionId);
    const key = turnScopeKey(owner, session);
    const existing = sessions.get(key);
    const hasTurnId = hasOwn(request, 'turnId');
    const wantedTurn = hasTurnId ? (request.turnId ?? null) : (existing?.turnId ?? null);
    if (!existing || (hasTurnId && existing.turnId !== wantedTurn)) {
      const created = newState(owner, session, wantedTurn, null);
      sessions.set(key, created);
      return created;
    }
    return existing;
  }

  /** States visible to a record_understanding / markCandidate lookup. */
  function scopedStates(request) {
    const owner = ownerKeyOf(request.ownerId);
    const hasSession = hasOwn(request, 'sessionId') && request.sessionId !== undefined;
    const session = sessionKeyOf(request.sessionId);
    const hasTurn = hasOwn(request, 'turnId');
    return [...sessions.entries()]
      .filter(([, state]) => (
        state.ownerId === owner
        && (!hasSession || state.sessionId === session)
        && (!hasTurn || state.turnId === (request.turnId ?? null))
      ))
      .map(([key, state]) => ({ key, state }));
  }

  function findScopedCandidate(candidateId, states) {
    for (const { state } of states) {
      if (state.candidates.has(candidateId)) {
        return { state, candidate: state.candidates.get(candidateId) };
      }
    }
    return null;
  }

  function stateView(state, dnm = null) {
    if (!state) return null;
    const candidates = visibleCandidatesOf(state, dnm);
    const visibleIds = new Set(candidates.map((candidate) => candidate.id));
    const visibleEdgeIds = new Set(
      candidates
        .map((candidate) => candidate.edgeId)
        .filter((edgeId) => typeof edgeId === 'string' && edgeId.length > 0),
    );
    return {
      ownerId: state.ownerId,
      sessionId: state.sessionId,
      turnId: state.turnId,
      mode: state.mode,
      candidateIds: candidates.map((candidate) => candidate.id),
      candidates: candidates.map((candidate) => clone(candidate)),
      notes: clone(state.notes.filter((note) => !noteBlocked(note, state, dnm))),
      usedAssociationIds: [...state.usedAssociationIds].filter((id) => visibleIds.has(id)),
      usedEdgeIds: [...state.usedEdgeIds].filter((id) => visibleEdgeIds.has(id)),
      callbackUsed: state.callbackUsed,
    };
  }

  /**
   * Eligible target records for association: same hard filter spirit as
   * recall (state active/provisional, owner:desk, not paused, valid time, no
   * tombstone, active DoNotMention record/term). Read-only.
   */
  function eligibleRecords(nowMs, scope = {}) {
    if (typeof store.findRecords !== 'function') {
      throw new MemoryRuleError('UNAVAILABLE', 'association store lacks findRecords');
    }
    const rows = store.findRecords({});
    if (!Array.isArray(rows)) throw new MemoryRuleError('UNAVAILABLE', 'findRecords returned no array');
    const dnmRows = typeof store.findDoNotMentions === 'function'
      ? (store.findDoNotMentions({}) ?? [])
      : [];
    // Reuse recall-service's exact DNM semantics: scopeApplies handles
    // owner:desk / channel:<channelId> / session:<sessionId> / bare names and
    // activeDoNotMentions also drops revokedAt + expired rows.
    const dnm = makeDoNotMentionMatcher(
      activeDoNotMentions(dnmRows, nowMs),
      { sessionId: scope.sessionId, channelId: scope.channelId },
    );

    const timeOk = (record) => {
      try {
        if (isNonEmptyString(record.validFrom) && toEpochMs(record.validFrom) > nowMs) return false;
        if (isNonEmptyString(record.validTo) && toEpochMs(record.validTo) <= nowMs) return false;
        if (isNonEmptyString(record.expiresAt) && toEpochMs(record.expiresAt) <= nowMs) return false;
      } catch {
        return false;
      }
      return true;
    };
    const tombstoned = (id) => typeof store.getTombstone === 'function' && Boolean(store.getTombstone(id));

    return rows.filter((record) => {
      if (!record || typeof record.id !== 'string' || record.id.length === 0) return false;
      if (record.state !== 'active' && record.state !== 'provisional') return false;
      if (record.scope !== 'owner:desk') return false;
      if (record.paused === true) return false;
      // Down-ranked dormant curiosity records need a strong cue to be shown
      // by recall; association has no strong-cue caller input, so exclude
      // them here as well.
      if (record.entry === 'curiosity' && record.curiosityState === 'dormant') return false;
      if (dnm.blocksRecord(record)) return false;
      if (tombstoned(record.id)) return false;
      return timeOk(record);
    });
  }

  /**
   * One-step expansion:
   *   1) cue terms match seed records (plus explicit sourceRecordIds);
   *   2) existing AssociationEdges incident to a seed give one-hop targets;
   *   3) for a remaining cue-matched record (not the top seed) a weak
   *      thematic lexical candidate is allowed. No recursion is performed.
   * Returns at most `limit` (<=2) candidate drafts without storing them.
   */
  function draftCandidates(records, request, state, now, limit) {
    if (limit <= 0 || records.length === 0) return [];
    const cue = request.cue;
    const terms = extractCueTerms(cue);
    const byId = new Map(records.map((record) => [record.id, record]));
    const excludedTargets = new Set(Array.isArray(request.excludeRecordIds) ? request.excludeRecordIds : []);
    const scores = new Map();
    const sharedTerms = new Map();
    for (const record of records) {
      let score = 0;
      const hay = recordHaystack(record);
      const shared = [];
      let total = 0;
      for (const { term, weight } of terms) {
        total += weight;
        if (hay.includes(term)) {
          score += weight;
          shared.push(term);
        }
      }
      scores.set(record.id, total > 0 ? clamp01(score / total) : 0);
      sharedTerms.set(record.id, shared);
    }

    const seeds = records
      .filter((record) => (scores.get(record.id) ?? 0) > 0)
      .sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0) || a.id.localeCompare(b.id));
    if (Array.isArray(request.sourceRecordIds)) {
      for (const sourceId of request.sourceRecordIds) {
        const record = byId.get(sourceId);
        if (record && !seeds.some((seed) => seed.id === sourceId)) seeds.push(record);
      }
    }
    if (seeds.length === 0) return [];

    const edges = typeof store.findAssociationEdges === 'function'
      ? (store.findAssociationEdges({}) ?? [])
      : [];
    const bestByTarget = new Map();
    const addDraft = (draft) => {
      const targetId = draft.targetMemoryId;
      if (!targetId) return;
      if (excludedTargets.has(targetId) || state.seenTargetIds.has(targetId)) return;
      if (!byId.has(targetId)) return;
      const previous = bestByTarget.get(targetId);
      if (
        previous
        && (previous.score > draft.score
          || (previous.score === draft.score && previous.relation <= draft.relation))
      ) {
        return;
      }
      bestByTarget.set(targetId, draft);
    };

    const edgeFallbackWhy = (seed, target) => `这让我想到「${target.gist || seed.gist || '那条记忆'}」。`;
    const allEdges = Array.isArray(edges) ? edges : [];
    // Local to this call: retain seed and original edge ordering exactly.
    // Small requests avoid the extra indexing allocation.
    const incident = seeds.length >= 8 ? new Map(seeds.map(seed => [seed.id, []])) : null;
    if (incident !== null) {
      for (const edge of allEdges) {
        if (!edge || typeof edge !== 'object') continue;
        incident.get(edge.fromRecordId)?.push(edge);
        if (edge.toRecordId !== edge.fromRecordId) incident.get(edge.toRecordId)?.push(edge);
      }
    }
    for (const seed of seeds) {
      const seedScore = scores.get(seed.id) ?? 0;
      for (const edge of incident === null ? allEdges : incident.get(seed.id)) {
        if (!edge || typeof edge !== 'object') continue;
        if (edge.fromRecordId !== seed.id && edge.toRecordId !== seed.id) continue;
        const targetId = edge.fromRecordId === seed.id ? edge.toRecordId : edge.fromRecordId;
        if (typeof targetId !== 'string' || targetId === seed.id) continue;
        const target = byId.get(targetId);
        if (!target) continue;
        const relation = ASSOCIATION_RELATIONS.includes(edge.relation) ? edge.relation : 'thematic';
        const strength = Number.isFinite(edge.strength) ? clamp01(edge.strength) : 0.5;
        addDraft({
          sourceMemoryId: seed.id,
          targetMemoryId: targetId,
          targetConcept: null,
          relation,
          why: isNonEmptyString(edge.why) ? edge.why : edgeFallbackWhy(seed, target),
          score: round6(clamp01(0.55 * seedScore + 0.45 * strength)),
          edgeId: typeof edge.id === 'string' ? edge.id : null,
        });
      }
    }

    // Weak lexical fallback, only from the top cue-matched seed to other
    // cue-matched records. Still one step and never recursive.
    const topSeed = seeds[0];
    const otherSeedIds = new Set(seeds.slice(1).map(seed => seed.id));
    for (const target of records) {
      if (target.id === topSeed.id) continue;
      const relevance = scores.get(target.id) ?? 0;
      if (relevance <= 0) continue;
      if (otherSeedIds.has(target.id)) {
        const shared = sharedTerms.get(target.id) ?? [];
        addDraft({
          sourceMemoryId: topSeed.id,
          targetMemoryId: target.id,
          targetConcept: null,
          relation: 'thematic',
          why: shared.length > 0
            ? `都说到「${shared[0]}」，这让我想到那条。`
            : '这两条好像说到同一件事。',
          score: round6(clamp01(0.7 * relevance)),
          edgeId: null,
        });
      }
    }

    const ranked = [...bestByTarget.values()].sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.targetMemoryId !== b.targetMemoryId) return a.targetMemoryId < b.targetMemoryId ? -1 : 1;
      return a.relation < b.relation ? -1 : (a.relation > b.relation ? 1 : 0);
    });
    return ranked.slice(0, limit).map((draft) => {
      const id = nextId('assoc');
      return {
        id,
        cue,
        sourceMemoryId: draft.sourceMemoryId,
        targetMemoryId: draft.targetMemoryId,
        targetConcept: draft.targetConcept,
        relation: draft.relation,
        why: draft.why,
        score: draft.score,
        status: ASSOCIATION_CANDIDATE_STATUS.SUGGESTED,
        expiresAt: null,
        turnId: state.turnId,
        ...(typeof draft.edgeId === 'string' ? { edgeId: draft.edgeId } : {}),
        createdAt: now,
        updatedAt: now,
      };
    });
  }

  function gateView(state, mode, candidates) {
    const allowance = callbackAllowance(mode);
    const remaining = Math.max(0, allowance - state.callbackUsed);
    return {
      mode,
      allowance,
      used: state.callbackUsed,
      remaining,
      candidateIds: candidates.map((candidate) => candidate.id),
    };
  }

  /**
   * `associate(opKey, cue, limit)` — read-only one-step expansion.
   *
   * Request extensions supplied by the provider handle (all optional):
   *   sessionId, turnId          turn-scope namespace (authoritative in handle)
   *   mode                       companion | task | mixed (default mixed)
   *   sourceRecordIds            extra seed records ("from the current record")
   *   excludeRecordIds           records already shown this turn
   *
   * Result: { ok:true, turnId, candidates, gate, replayed }
   *       | { ok:false, code, reason, candidates:[], replayed:false }
   * `gate.allowance` is derived from the existing projection callback quota.
   * record_understanding enforces the quota; `associate` itself never marks
   * a candidate dropped merely because the caller might not speak it.
   */
  function associate(request) {
    if (!isPlainObject(request)) return { ...invalid('REQUEST_NOT_OBJECT'), candidates: [], replayed: false };
    if (!isNonEmptyString(request.opKey)) {
      return { ...invalid('OPKEY_REQUIRED'), candidates: [], replayed: false };
    }
    if (!isNonEmptyString(request.cue)) {
      return { ...invalid('CUE_REQUIRED'), candidates: [], replayed: false };
    }
    const limit = normalizeLimit(request.limit);
    if (limit === null) return { ...invalid('LIMIT_INVALID'), candidates: [], replayed: false };
    const sourceRecordIds = normalizeStringList(request.sourceRecordIds);
    if (sourceRecordIds === null) {
      return { ...invalid('SOURCE_RECORD_IDS_INVALID'), candidates: [], replayed: false };
    }
    const excludeRecordIds = normalizeStringList(request.excludeRecordIds);
    if (excludeRecordIds === null) {
      return { ...invalid('EXCLUDE_RECORD_IDS_INVALID'), candidates: [], replayed: false };
    }

    let state;
    let now;
    try {
      now = nowIso();
      state = ensureState(request);
      // Once beginTurn supplied the provider's routed mode, caller mode can
      // never override it. Only a state with no turn mode yet (direct service
      // use without beginTurn) may take a first valid mode as its default.
      if (state.mode === null) {
        const initialMode = explicitModeOf(request.mode ?? request.context?.mode);
        if (initialMode !== null) state.mode = initialMode;
      }
      const mode = state.mode ?? 'mixed';
      if (state.mode === null) state.mode = mode;
      // Logical payload = the design signature inputs only. mode / shown ids
      // (sourceRecordIds / excludeRecordIds) are provider turn context, like
      // touch's injectedRecordIds, and must not turn a transport retry into a
      // spurious STALE when that context changed.
      const payloadKey = stableStringify({ cue: request.cue, limit });
      const channelId = channelIdOf(request);
      const dnm = dnmForContext(request.sessionId, channelId);
      const previous = state.operations.get(request.opKey);
      if (previous) {
        if (previous.method !== ASSOCIATION_METHODS.ASSOCIATE || previous.payloadKey !== payloadKey) {
          return { ...stale(), candidates: [], replayed: false };
        }
        const replay = clone(previous.result);
        if (Array.isArray(replay.candidates)) {
          replay.candidates = replay.candidates.filter((candidate) => !candidateBlocked(candidate, dnm));
          if (replay.gate && typeof replay.gate === 'object') {
            replay.gate.candidateIds = replay.candidates.map((candidate) => candidate.id);
          }
        }
        return { ...replay, replayed: true };
      }

      const nowMs = toEpochMs(now, 'now');
      const records = eligibleRecords(nowMs, {
        sessionId: request.sessionId,
        channelId,
      }).map((record) => clone(record));
      const drafts = draftCandidates(records, {
        cue: request.cue,
        sourceRecordIds,
        excludeRecordIds,
      }, state, now, limit).filter((candidate) => !candidateBlocked(candidate, dnm));
      for (const candidate of drafts) {
        state.candidates.set(candidate.id, candidate);
        state.candidateOrder.push(candidate.id);
        if (isNonEmptyString(candidate.targetMemoryId)) {
          state.seenTargetIds.add(candidate.targetMemoryId);
        }
      }
      const result = {
        ok: true,
        turnId: state.turnId,
        candidates: drafts.map((candidate) => clone(candidate)),
        gate: gateView(state, mode, drafts),
      };
      state.operations.set(request.opKey, {
        method: ASSOCIATION_METHODS.ASSOCIATE,
        payloadKey,
        result: clone(result),
      });
      return { ...clone(result), replayed: false };
    } catch (error) {
      return {
        ok: false,
        code: ASSOCIATION_CODES.UNAVAILABLE,
        reason: error?.message ?? String(error),
        candidates: [],
        replayed: false,
      };
    }
  }

  function normalizeClaims(raw) {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) return null;
    const out = [];
    for (const item of raw) {
      if (!isPlainObject(item)) return null;
      if (!isNonEmptyString(item.text)) return null;
      if (!ASSOCIATION_CLAIM_LAYERS.includes(item.layer)) return null;
      const sourceIds = normalizeStringList(item.sourceIds);
      if (sourceIds === null) return null;
      out.push({ text: item.text, layer: item.layer, sourceIds });
    }
    return out;
  }

  function storeOperation(state, opKey, method, payloadKey, result) {
    state.operations.set(opKey, { method, payloadKey, result: clone(result) });
  }

  /**
   * `record_understanding({ opKey, candidateId, herWords, sourceIds,
   * uncertainty, claims? })` — writes ONLY this turn's UnderstandingNote and
   * used-association trace. Returns `{ok:true, note, status, ...}` where
   * status is `mentioned` or `followed` per the design signature.
   *
   * `followed:true` is an optional provider extension; a `lookup` claim also
   * selects followed. Saying it consumes this turn's single callback quota.
   * In task mode (allowance 0) or after the quota is used, the candidate is
   * marked `dropped` and BUDGET is returned with no note.
   */
  function recordUnderstanding(request) {
    if (!isPlainObject(request)) return invalid('REQUEST_NOT_OBJECT');
    if (!isNonEmptyString(request.opKey)) return invalid('OPKEY_REQUIRED');
    if (!isNonEmptyString(request.candidateId)) return invalid('CANDIDATE_ID_REQUIRED');
    if (!isNonEmptyString(request.herWords)) return invalid('HER_WORDS_REQUIRED');
    if (!isNonEmptyString(request.uncertainty)) return invalid('UNCERTAINTY_REQUIRED');
    const sourceIds = normalizeStringList(request.sourceIds);
    if (sourceIds === null) return invalid('SOURCE_IDS_INVALID');
    const claims = normalizeClaims(request.claims);
    if (claims === null) return invalid('CLAIMS_INVALID');
    if (request.followed !== undefined && typeof request.followed !== 'boolean') {
      return invalid('FOLLOWED_INVALID');
    }
    const followed = request.followed === true || claims.some((claim) => claim.layer === 'lookup');
    const payloadKey = stableStringify({
      candidateId: request.candidateId,
      herWords: request.herWords,
      sourceIds,
      uncertainty: request.uncertainty,
      claims,
      followed,
    });

    try {
      const states = scopedStates(request);
      const channelId = channelIdOf(request);
      const dnm = dnmForContext(request.sessionId, channelId);
      const found = findScopedCandidate(request.candidateId, states);
      // A candidate hidden by a DoNotMention added after it was drafted is
      // treated as absent on every read path (including an opKey replay).
      if (found && candidateBlocked(found.candidate, dnm)) return invalid('CANDIDATE_NOT_FOUND');
      for (const { state } of states) {
        const previous = state.operations.get(request.opKey);
        if (!previous) continue;
        if (
          previous.method !== ASSOCIATION_METHODS.RECORD_UNDERSTANDING
          || previous.payloadKey !== payloadKey
        ) {
          return stale();
        }
        return { ...clone(previous.result), replayed: true };
      }

      if (!found) return invalid('CANDIDATE_NOT_FOUND');
      const { state, candidate } = found;
      if (candidate.status !== ASSOCIATION_CANDIDATE_STATUS.SUGGESTED) {
        return { ...invalid('CANDIDATE_NOT_SUGGESTED'), status: candidate.status };
      }
      // The turn mode comes only from beginTurn; caller mode is ignored.
      const mode = state.mode ?? 'mixed';
      if (state.mode === null) state.mode = mode;
      const allowance = callbackAllowance(mode);
      if (state.callbackUsed >= allowance) {
        candidate.status = ASSOCIATION_CANDIDATE_STATUS.DROPPED;
        candidate.droppedReason = 'callback_gate';
        candidate.updatedAt = nowIso();
        return {
          ok: false,
          code: ASSOCIATION_CODES.BUDGET,
          reason: 'CALLBACK_QUOTA',
          candidateId: request.candidateId,
          status: candidate.status,
        };
      }

      const now = nowIso();
      const status = followed
        ? ASSOCIATION_CANDIDATE_STATUS.FOLLOWED
        : ASSOCIATION_CANDIDATE_STATUS.MENTIONED;
      const note = {
        id: nextId('note'),
        turnId: state.turnId,
        candidateId: request.candidateId,
        herWords: request.herWords,
        claims: clone(claims),
        sourceIds: [...sourceIds],
        uncertainty: request.uncertainty,
        toldAt: now,
        createdAt: now,
        updatedAt: now,
      };
      state.notes.push(note);
      candidate.status = status;
      candidate.updatedAt = now;
      state.callbackUsed += 1;
      state.usedAssociationIds.add(candidate.id);
      if (isNonEmptyString(candidate.edgeId)) state.usedEdgeIds.add(candidate.edgeId);

      const result = {
        ok: true,
        turnId: state.turnId,
        candidateId: candidate.id,
        status,
        note: clone(note),
        usedAssociationIds: [...state.usedAssociationIds],
        usedEdgeIds: [...state.usedEdgeIds],
      };
      storeOperation(state, request.opKey, ASSOCIATION_METHODS.RECORD_UNDERSTANDING, payloadKey, result);
      return { ...clone(result), replayed: false };
    } catch (error) {
      return {
        ok: false,
        code: ASSOCIATION_CODES.UNAVAILABLE,
        reason: error?.message ?? String(error),
        replayed: false,
      };
    }
  }

  /**
   * Advance a turn candidate's status without writing any long-term row.
   * `searched` is the seam a real inquiry uses after the candidate was
   * followed; `dropped` records a gate/stale drop. Invalid transitions are
   * rejected (dropped is terminal).
   */
  function markCandidate(request) {
    if (!isPlainObject(request)) return invalid('REQUEST_NOT_OBJECT');
    if (!isNonEmptyString(request.candidateId)) return invalid('CANDIDATE_ID_REQUIRED');
    if (!Object.values(ASSOCIATION_CANDIDATE_STATUS).includes(request.status)) {
      return invalid('CANDIDATE_STATUS_INVALID');
    }
    try {
      const found = findScopedCandidate(request.candidateId, scopedStates(request));
      if (!found) return invalid('CANDIDATE_NOT_FOUND');
      const { state, candidate } = found;
      const dnm = dnmForContext(
        state.sessionId,
        channelIdOf(request),
      );
      if (candidateBlocked(candidate, dnm)) return invalid('CANDIDATE_NOT_FOUND');
      if (candidate.status === request.status) {
        return { ok: true, candidate: clone(candidate), unchanged: true };
      }
      if (!CANDIDATE_TRANSITIONS[candidate.status]?.includes(request.status)) {
        return invalid('CANDIDATE_STATUS_TRANSITION');
      }
      const now = nowIso();
      candidate.status = request.status;
      candidate.updatedAt = now;
      if (request.status === ASSOCIATION_CANDIDATE_STATUS.DROPPED) {
        candidate.droppedReason = isNonEmptyString(request.reason) ? request.reason : 'dropped';
      }
      if (request.status === ASSOCIATION_CANDIDATE_STATUS.FOLLOWED
        || request.status === ASSOCIATION_CANDIDATE_STATUS.SEARCHED) {
        state.usedAssociationIds.add(candidate.id);
        if (isNonEmptyString(candidate.edgeId)) state.usedEdgeIds.add(candidate.edgeId);
      }
      return { ok: true, candidate: clone(candidate), unchanged: false };
    } catch (error) {
      return {
        ok: false,
        code: ASSOCIATION_CODES.UNAVAILABLE,
        reason: error?.message ?? String(error),
      };
    }
  }

  /**
   * Read-only lookup. With a scope ({ownerId?, sessionId, turnId?}) it only
   * returns a candidate from that exact owner+session (and matching turn).
   * The unscoped form is a debug/test peek only; write-service always passes
   * the full scope so a candidate can never cross sessions/turns/owners.
   */
  function getCandidate(candidateId, scope) {
    if (!isNonEmptyString(candidateId)) return null;
    if (scope !== undefined && scope !== null) {
      if (!isPlainObject(scope) || !isNonEmptyString(scope.sessionId)) return null;
      const state = sessions.get(turnScopeKey(scope.ownerId, scope.sessionId));
      if (!state) return null;
      if (hasOwn(scope, 'turnId') && state.turnId !== (scope.turnId ?? null)) return null;
      const candidate = state.candidates.get(candidateId);
      if (!candidate) return null;
      try {
        const dnm = dnmForContext(
          scope.sessionId,
          channelIdOf(scope),
        );
        if (candidateBlocked(candidate, dnm)) return null;
      } catch {
        return null; // fail closed: an unreadable DNM list hides the candidate
      }
      return clone(candidate);
    }
    for (const state of sessions.values()) {
      if (!state.candidates.has(candidateId)) continue;
      const candidate = state.candidates.get(candidateId);
      try {
        if (candidateBlocked(candidate, dnmForContext(state.sessionId, 'owner:desk'))) return null;
      } catch {
        return null;
      }
      return clone(candidate);
    }
    return null;
  }

  /**
   * Mark a followed candidate as used by one successful gated appraise.
   * Only a same-owner/same-session/same-turn candidate with status followed
   * and no prior consumption may be consumed. Never writes long-term rows.
   */
  function consumeCandidate(candidateId, scope) {
    if (!isNonEmptyString(candidateId)) return null;
    if (!isPlainObject(scope) || !isNonEmptyString(scope.sessionId)) return null;
    const state = sessions.get(turnScopeKey(scope.ownerId, scope.sessionId));
    if (!state) return null;
    if (hasOwn(scope, 'turnId') && state.turnId !== (scope.turnId ?? null)) return null;
    const candidate = state.candidates.get(candidateId);
    if (!candidate || candidate.status !== ASSOCIATION_CANDIDATE_STATUS.FOLLOWED) return null;
    if (candidate.consumedAt) return null;
    try {
      const dnm = dnmForContext(
        scope.sessionId,
        channelIdOf(scope),
      );
      if (candidateBlocked(candidate, dnm)) return null;
    } catch {
      return null;
    }
    const now = nowIso();
    candidate.consumedAt = now;
    if (isNonEmptyString(scope.recordId)) candidate.consumedByRecordId = scope.recordId;
    candidate.updatedAt = now;
    state.usedAssociationIds.add(candidate.id);
    if (isNonEmptyString(candidate.edgeId)) state.usedEdgeIds.add(candidate.edgeId);
    return clone(candidate);
  }

  /** Read-only view of one owner+session's current turn (traces/tests). */
  function getTurnState(sessionId, ownerId) {
    const state = sessions.get(turnScopeKey(ownerId, sessionKeyOf(sessionId)));
    if (!state) return null;
    try {
      return stateView(state, dnmForContext(sessionId, 'owner:desk'));
    } catch {
      return null; // fail closed rather than expose the unfiltered state
    }
  }

  /**
   * M2-03 deletion_residual probe: does ANY turn state still expose a visible
   * candidate or note that references this record id? A hidden/stale candidate
   * (post-forget canonical filter) does not count. Read-only.
   */
  function exposesRecord(recordId) {
    if (!isNonEmptyString(recordId)) return false;
    for (const state of sessions.values()) {
      let view;
      try {
        view = stateView(state, dnmForContext(state.sessionId, 'owner:desk'));
      } catch {
        return true; // unverifiable => report a possible residual (fail closed)
      }
      if (!view) continue;
      if (view.candidates.some((candidate) => (
        candidate.sourceMemoryId === recordId || candidate.targetMemoryId === recordId
      ))) return true;
      if (view.notes.some((note) => {
        const ids = [
          ...(Array.isArray(note.sourceIds) ? note.sourceIds : []),
          ...(Array.isArray(note.claims)
            ? note.claims.flatMap((claim) => (Array.isArray(claim?.sourceIds) ? claim.sourceIds : []))
            : []),
        ];
        return ids.includes(recordId);
      })) return true;
    }
    return false;
  }

  /**
   * Explicitly start a turn (called by the provider after projectForStep).
   * A different turnId clears all previous turn-scope candidates/notes/trace.
   */
  function beginTurn(sessionId, turnId, mode, ownerId) {
    const owner = ownerKeyOf(ownerId);
    const session = sessionKeyOf(sessionId);
    const key = turnScopeKey(owner, session);
    const nextTurnId = turnId ?? null;
    const existing = sessions.get(key);
    let changed = false;
    // R5-style fail-closed: a turnId-less projection is a *loose* turn. Never
    // let null === null keep old candidates/notes/quota across two loose turns.
    if (!existing || nextTurnId === null || existing.turnId !== nextTurnId) {
      sessions.set(key, newState(owner, session, nextTurnId, mode));
      changed = true;
    } else if (mode !== undefined && mode !== null) {
      const normalized = explicitModeOf(mode);
      if (normalized !== null) existing.mode = normalized;
    }
    return { ...stateView(sessions.get(key), dnmForContext(session, 'owner:desk')), changed };
  }

  function resetSession(sessionId, ownerId) {
    return sessions.delete(turnScopeKey(ownerId, sessionKeyOf(sessionId)));
  }

  function clear() {
    sessions.clear();
  }

  function __debug() {
    let candidateCount = 0;
    let noteCount = 0;
    for (const state of sessions.values()) {
      candidateCount += state.candidates.size;
      noteCount += state.notes.length;
    }
    return {
      sessions: sessions.size,
      candidates: candidateCount,
      notes: noteCount,
      policyVersion,
    };
  }

  return Object.freeze({
    associate,
    recordUnderstanding,
    record_understanding: recordUnderstanding,
    markCandidate,
    getCandidate,
    consumeCandidate,
    getTurnState,
    exposesRecord,
    beginTurn,
    resetSession,
    clear,
    __debug,
  });
}
