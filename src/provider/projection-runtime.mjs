/**
 * M1-05 production wiring — per-turn Context Projection runtime.
 *
 * fish 1.3.5 has no provider-side prompt-injection handle method: the only
 * real provider text path is handle.recall -> files -> "过去留下的记忆".
 * The descriptor exposes read-only contextForStep()/sessionContext() with the
 * current projection (sections/context + turnId). So the bundle exposes a
 * provider-private, Session-Gate-checked entry:
 *
 *     handle.internal.projectForStep(payload)  -> Promise<projection outcome>
 *
 * A host pre-step hook (or an equivalent optional handle path) calls it with
 * the current cue and injects the returned `text` as its own provider-marked
 * block (never as `fish:cue`, never back into ingest). With no candidate the
 * text is '' and nothing should be injected.
 *
 * The runtime owns the per-session, per-turn `turnState`
 * ({shownRecordIds, shownQuestionIds, callbackUsed}) in memory only. It is
 * reset on a new turnId, on releaseSession(sessionId) and on dispose.
 * The same turn entry also carries the M15-02 touch context
 * ({inquiryIds, evidenceIds}) that future begin_inquiry / record_evidence
 * calls (M15-09) will populate through `addTurnContext`. `getTurn` is the
 * read side used by handle.internal.curiosity_touch so `injectedRecordIds`
 * literally equals the turn's shownRecordIds.
 * Nothing here writes to the Repository; the recall source is read-only.
 *
 * `recallPort` is the recall bridge ({recall(request)}); it may return a
 * Promise (lazy module discovery on the first call). `projector` options are
 * passed to createProjection — importantly, callbacks can only be admitted
 * when a recordFilter is supplied (fail-closed, handled by projection.mjs).
 */

import {
  createProjection,
  createTurnState,
} from '../services/projection.mjs';
import { routeMode } from '../services/mode-router.mjs';
import { toEpochMs } from '../core/time.mjs';
import {
  activeDoNotMentions,
  makeDoNotMentionMatcher,
  passesHardFilters,
} from '../services/dnm.mjs';

function emptyOutcome(code, detail) {
  const out = {
    ok: false,
    code,
    mode: 'mixed',
    turnId: null,
    clues: [],
    text: '',
    state: createTurnState(null),
    shownRecordIds: [],
    shownQuestionIds: [],
    errors: [code],
    truncated: false,
  };
  if (detail !== undefined) out.detail = detail;
  return out;
}

/**
 * M15-07: when `store` exposes `findDoNotMentions`, every projection builds
 * the SAME active+scope matcher recall uses and passes it (plus a full
 * record filter incl. time/state/scope/tombstone) into createProjection.
 * That makes Projection a DNM hard-filter surface on its own, even when an
 * injected recallPort returned raw hits, and admits callbacks only after
 * the same filter (not merely because they were supplied).
 *
 * @param {{ recallPort?: {recall: Function} | null, sanitizeMemory?: Function,
 *           maxChars?: number, maxRecords?: number, recordFilter?: Function,
 *           store?: object | null, now?: unknown }} [options]
 */
export function createProjectionRuntime(options = {}) {
  const opts = options ?? {};
  const recallPort = opts.recallPort ?? null;
  const store = opts.store ?? null;
  const nowOption = opts.now;
  const projector = createProjection({
    sanitizeMemory: opts.sanitizeMemory,
    ...(opts.maxChars === undefined ? {} : { maxChars: opts.maxChars }),
    ...(opts.maxRecords === undefined ? {} : { maxRecords: opts.maxRecords }),
    ...(typeof opts.recordFilter === 'function' ? { recordFilter: opts.recordFilter } : {}),
  });

  /**
   * sessionId -> { turnId, state } — the authoritative projected turn. ONLY a
   * successful projectForStep (with an authoritative projection.turnId) can
   * create/replace this entry (R5-F1/R5-F2).
   */
  const turnStates = new Map();
  /**
   * sessionId -> state for turnId-less projections. It is NOT a "turn state"
   * (never listed in __debug().turns) but still pins shownRecordIds so a
   * projection without a turnId cannot silently allow self_recall.
   */
  const looseStates = new Map();
  /**
   * sessionId -> Map<turnKey, {inquiryIds:Set, evidenceIds:Set}>. This is
   * only the turn's explore evidence/inquiry context; addTurnContext never
   * creates/replaces shown state or switches the authoritative turn.
   */
  const contextByTurn = new Map();
  const NULL_TURN_KEY = '\u0000no-turn';

  /**
   * Build the per-call DNM visibility context from the canonical store.
   * Throws when time or DoNotMention rows are unreadable; projectForStep then
   * fails closed (empty UNAVAILABLE outcome) instead of showing candidates.
   */
  function visibilityFor(sessionId, channelId) {
    if (!store || typeof store.findDoNotMentions !== 'function') return null;
    const raw = typeof nowOption === 'function' ? nowOption() : (nowOption ?? new Date());
    const nowMs = toEpochMs(raw, 'now');
    const rows = store.findDoNotMentions({});
    if (rows && typeof rows.then === 'function') {
      throw new TypeError('DoNotMention lookup must be synchronous');
    }
    const dnm = makeDoNotMentionMatcher(activeDoNotMentions(rows, nowMs), {
      sessionId,
      channelId,
    });
    const tombstone = (id) => (
      typeof store.getTombstone === 'function' && Boolean(store.getTombstone(id))
    );
    const recordFilter = (record) => (
      passesHardFilters(record, { channelId, nowMs, dnm })
      && !tombstone(record.id)
    );
    return { dnm, recordFilter, nowMs, channelId };
  }

  function contextKey(turnId) {
    return typeof turnId === 'string' && turnId.length > 0 ? turnId : NULL_TURN_KEY;
  }

  function emptyContext() {
    return { inquiryIds: new Set(), evidenceIds: new Set() };
  }

  function idList(value) {
    if (value === null || value === undefined) return [];
    if (value instanceof Set) return [...value].filter((id) => typeof id === 'string' && id.length > 0);
    if (!Array.isArray(value)) return [];
    return value.filter((id) => typeof id === 'string' && id.length > 0);
  }

  function contextFor(sessionId, turnId) {
    const entry = contextByTurn.get(sessionId)?.get(contextKey(turnId));
    return {
      inquiryIds: [...(entry?.inquiryIds ?? [])],
      evidenceIds: [...(entry?.evidenceIds ?? [])],
    };
  }

  function makeView(sessionId, turnId, state) {
    const context = contextFor(sessionId, turnId);
    return {
      turnId: turnId ?? null,
      shownRecordIds: state ? [...state.shownRecordIds] : [],
      shownQuestionIds: state ? [...state.shownQuestionIds] : [],
      callbackUsed: state ? state.callbackUsed : 0,
      inquiryIds: context.inquiryIds,
      evidenceIds: context.evidenceIds,
    };
  }

  /**
   * View of the turn-scope state. With an explicit turnId only that turn is
   * described (its state if it is the authoritative projected turn, plus any
   * context registered for that turn). Without a turnId this returns the
   * current authoritative view: the latest projected turn plus the union of
   * any turnId-less (loose) shown ids.
   */
  function getTurn(sessionId, turnId) {
    if (typeof turnId === 'string' && turnId.length > 0) {
      const entry = turnStates.get(sessionId);
      const state = entry && entry.turnId === turnId ? entry.state : null;
      const context = contextFor(sessionId, turnId);
      if (!state && context.inquiryIds.length === 0 && context.evidenceIds.length === 0) return null;
      return makeView(sessionId, turnId, state);
    }

    const entry = turnStates.get(sessionId);
    const loose = looseStates.get(sessionId);
    if (!entry && !loose) return null;
    if (!entry) return makeView(sessionId, null, loose);

    const view = makeView(sessionId, entry.turnId, entry.state);
    if (loose) {
      view.shownRecordIds = [...new Set([...view.shownRecordIds, ...loose.shownRecordIds])];
      view.shownQuestionIds = [...new Set([...view.shownQuestionIds, ...loose.shownQuestionIds])];
      view.callbackUsed = Math.max(view.callbackUsed, loose.callbackUsed);
    }
    return view;
  }

  /**
   * M15-02: record inquiry/evidence ids for a turn's explore context
   * (begin_inquiry / record_evidence will call this). This writes ONLY the
   * separate contextByTurn map: it never creates, replaces, or switches the
   * authoritative turn and never clears shownRecordIds (R5-F2).
   * With no turnId the current authoritative turn is used (or the null turn).
   */
  function addTurnContext(sessionId, turnId, additions = {}) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
    const current = turnStates.get(sessionId);
    const targetTurnId = (turnId === undefined || turnId === null)
      ? (current?.turnId ?? null)
      : turnId;
    const key = contextKey(targetTurnId);
    let byTurn = contextByTurn.get(sessionId);
    if (!byTurn) {
      byTurn = new Map();
      contextByTurn.set(sessionId, byTurn);
    }
    let entry = byTurn.get(key);
    if (!entry) {
      entry = emptyContext();
      byTurn.set(key, entry);
    }
    for (const inquiryId of idList(additions?.inquiryIds)) entry.inquiryIds.add(inquiryId);
    for (const evidenceId of idList(additions?.evidenceIds)) entry.evidenceIds.add(evidenceId);
    const state = targetTurnId !== null && current?.turnId === targetTurnId ? current.state : null;
    return makeView(sessionId, targetTurnId, state);
  }

  /**
   * @param {{ sessionId: string, context?: object|null, projection?: object|null,
   *           query?: string, mode?: string, turnId?: string|null, topK?: number,
   *           questionId?: string, clues?: object, strongCue?: boolean,
   *           callbacks?: Array, maxChars?: number, maxRecords?: number,
   *           maxQuestions?: number }} payload
   * @param {(() => boolean)} [guard] optional post-await lifecycle check; if
   *   supplied it must still authorize before any turn state is written.
   * @returns {Promise<object>} the createProjection outcome plus mode/turnId/etc.
   */
  async function projectForStep(payload = {}, guard = null) {
    const request = payload && typeof payload === 'object' ? payload : {};
    const sessionId = typeof request.sessionId === 'string' ? request.sessionId : '';
    const context = request.context && typeof request.context === 'object' ? request.context : null;
    const projection = request.projection ?? context?.projection ?? null;
    const turnId = request.turnId ?? projection?.turnId ?? null;
    // M15-04 review fix: do not pre-normalize a missing mode to 'mixed'.
    // routeMode reads an explicit mode first and otherwise uses intent / cue
    // words (ambiguous -> mixed), so the mode used by recall AND projection is
    // the real routed decision for this turn (never a forced default).
    const modeDecision = routeMode(request);
    const mode = modeDecision.mode;

    if (!recallPort || typeof recallPort.recall !== 'function') {
      return { ...emptyOutcome('UNAVAILABLE', 'recall port unavailable'), mode, turnId };
    }
    if (sessionId.length === 0) {
      return { ...emptyOutcome('INVALID', 'sessionId is required'), mode, turnId };
    }

    const channelId = typeof context?.channelId === 'string' ? context.channelId : 'owner:desk';
    let visibility = null;
    try {
      visibility = visibilityFor(sessionId, channelId);
    } catch {
      return { ...emptyOutcome('UNAVAILABLE', 'DoNotMention filter unavailable'), mode, turnId };
    }

    let recalled;
    try {
      recalled = await recallPort.recall({
        ...request,
        sessionId,
        ...(context === null ? {} : { context }),
        mode,
        projection,
        turnId,
      });
    } catch {
      return { ...emptyOutcome('UNAVAILABLE', 'recall failed'), mode, turnId };
    }
    // releaseSession/dispose (or a new bind) may have happened while the
    // read-only recall source was pending. Fail closed before reading the
    // returned hits or writing/resurrecting turnStates.
    if (guard !== null) {
      let stillAuthorized = false;
      try {
        stillAuthorized = guard() === true;
      } catch {
        stillAuthorized = false;
      }
      if (!stillAuthorized) {
        return {
          ...emptyOutcome('NOT_OWNER', 'authorization changed while awaiting recall'),
          mode,
          turnId,
        };
      }
    }
    if (!recalled || typeof recalled !== 'object' || recalled.ok === false) {
      const code = typeof recalled?.code === 'string' ? recalled.code : 'UNAVAILABLE';
      const errors = Array.isArray(recalled?.errors) && recalled.errors.length > 0
        ? recalled.errors
        : [code];
      return {
        ...emptyOutcome(code, 'recall returned no usable result'),
        mode,
        turnId,
        errors,
      };
    }

    const previous = turnId === null ? null : turnStates.get(sessionId);
    const sameTurn = Boolean(previous && previous.turnId === turnId);
    const turnState = turnId === null
      ? (looseStates.get(sessionId) ?? createTurnState(null))
      : (sameTurn ? previous.state : createTurnState(turnId));

    let out;
    try {
      out = projector.project({
        hits: Array.isArray(recalled.hits) ? recalled.hits : [],
        questions: Array.isArray(recalled.questions) ? recalled.questions : [],
        callbacks: Array.isArray(request.callbacks) ? request.callbacks : [],
        mode,
        turnId,
        projection,
        turnState,
        ...(visibility === null ? {} : {
          dnm: visibility.dnm,
          recordFilter: visibility.recordFilter,
        }),
        ...(request.maxChars === undefined ? {} : { maxChars: request.maxChars }),
        ...(request.maxRecords === undefined ? {} : { maxRecords: request.maxRecords }),
        ...(request.maxQuestions === undefined ? {} : { maxQuestions: request.maxQuestions }),
      });
    } catch {
      return { ...emptyOutcome('UNAVAILABLE', 'projection failed'), mode, turnId };
    }

    if (out.ok === true) {
      if (turnId === null) {
        // R5-F1: a real projection without a turnId still pins its shown
        // ids. It is kept in the separate loose map (not a named turn and not
        // listed in __debug().turns) and getTurn() unions it into the
        // current shown guard, so self_recall is rejected fail-closed.
        looseStates.set(sessionId, out.state);
      } else {
        // Only a successful projectForStep with an authoritative turnId may
        // switch the turn. Starting ANY named turn unconditionally ends the
        // turnId-less (loose) guard — otherwise the first named turn after a
        // no-turnId projection would keep rejecting its previously shown ids.
        looseStates.delete(sessionId);
        turnStates.set(sessionId, { turnId, state: out.state });
      }
    }
    return {
      ...out,
      modeSource: modeDecision.source,
      modeReason: modeDecision.reason,
      modeSignals: modeDecision.signals,
    };
  }

  /** Drop one session's turn-scope state (releaseSession) or all (dispose). */
  function reset(sessionId) {
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      turnStates.delete(sessionId);
      looseStates.delete(sessionId);
      contextByTurn.delete(sessionId);
    } else {
      clear();
    }
  }

  function clear() {
    turnStates.clear();
    looseStates.clear();
    contextByTurn.clear();
  }

  function __debug() {
    return {
      sessions: turnStates.size,
      turns: [...turnStates.entries()].map(([sessionId, value]) => ({
        sessionId,
        turnId: value.turnId,
        shownRecordIds: [...value.state.shownRecordIds],
        shownQuestionIds: [...value.state.shownQuestionIds],
        callbackUsed: value.state.callbackUsed,
        inquiryIds: contextFor(sessionId, value.turnId).inquiryIds,
        evidenceIds: contextFor(sessionId, value.turnId).evidenceIds,
      })),
      looseStates: [...looseStates.entries()].map(([sessionId, value]) => ({
        sessionId,
        shownRecordIds: [...value.shownRecordIds],
        shownQuestionIds: [...value.shownQuestionIds],
        callbackUsed: value.callbackUsed,
      })),
    };
  }

  return { projectForStep, reset, clear, getTurn, addTurnContext, __debug };
}
