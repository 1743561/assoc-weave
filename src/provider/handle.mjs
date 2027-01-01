/**
 * M1-03 — fishMemory handle skeleton.
 *
 * The 11 fish 1.4.7 handle methods are present with the minimal contract
 * shapes:
 *   status(): {connected, lastError?}                      (synchronous)
 *   bindSession(sessionId, {channelId, projection?})      (also thenable)
 *   releaseSession(sessionId) -> {released}
 *   recall({sessionId, context, query, topK}) -> {hits, gaps, files, errors, ok}
 *   read({sessionId, context, id}) -> {ref:{id}, body, title} | null
 *   write / update / project / ingest / consolidate / dispose
 * plus handle.transfer.{freeze, exportSnapshot, backup, stage, removeSource, activate}.
 *
 * `write` is the provider-owned entry that reaches the M1-04 write service
 * (fish 1.4.7 only checks that write/update/consolidate exist; it has no
 * call site for them, so this request shape is our frozen provider API, not
 * a claim about fish):
 *
 *   handle.write({
 *     sessionId, context,                    // Session Gate scope (re-checked)
 *     action: 'open_question' | 'appraise_and_commit' | 'record_anchor',
 *     request: { opKey, ...the write-service request fields },
 *   })
 *
 * The flat spelling is accepted too: gate fields + action + write-service
 * fields at the top level. Omitting action means write-service `write`
 * (entry='anchor' -> record_anchor, otherwise appraise_and_commit).
 *
 * `handle.internal.{open_question, appraise_and_commit, record_anchor}` are
 * non-contract conveniences that call the same gated write path.
 *
 * update / project / ingest remain skeletons in M1-03: they re-check the
 * Session Gate, then report that the service behind them (evidence ledger /
 * lifecycle) is not wired yet. They never write.
 *
 * M2-01 consolidate is wired: handle.consolidate(args) is Session-Gate gated
 * (plus global pause) and routes to the per-handle consolidate service:
 *   args = { sessionId, context, mode?: 'dryRun'|'apply'|'rollback',
 *            actions|operations|ops, baseRevision, opKey, now?, scope?,
 *            recordIds?, changeSetId?, revision? }
 *   - mode omitted + args.dryRun === true   -> dryRun(plan)
 *   - mode omitted + args.changeSetId/rollback -> rollback(changeSetId, opts)
 *   - otherwise                             -> apply(plan)  (design opKey)
 * Owner/session/channel/generation are re-derived from THIS handle's gate,
 * never trusted from the caller. `handle.internal.consolidate.*` exposes the
 * same gated entries (dryRun/apply/rollback/getChangeSet/listChangeSets/
 * getRevision/verifyChangeSet); the change set views omit the raw
 * authorization generation token. A successful, non-replayed apply/rollback
 * runs a synchronous canonical index catch-up (attached as `result.index`);
 * index failure never rolls the committed canonical state back.
 * `scope`, when given, must be the literal `owner:desk`; `recordIds`, when
 * given, is an allow-list limiting which records the explicit plan may touch.
 *
 * M2-02 transfer: handle.transfer keeps exactly the six fish methods
 * (freeze / exportSnapshot / backup / stage / removeSource / activate) and
 * delegates to the per-handle transfer service. Steps need an owner:desk
 * Session-Gate context supplied by the caller OR the owner-confirmed pending
 * fish transfer receipt (descriptor.transferStatus()) — fish pauses sessions
 * during its transfer, so the receipt is the authority there. The provider
 * never switches a backend itself. handle.internal.transfer.{status,
 * rollback,abort} are provider-private extras. Successful removeSource /
 * activate / rollback run a synchronous index catch-up.
 *
 * recall / read delegate to the injected (or lazily discovered) M1-05 recall
 * port; with no port they return an empty result / null and write nothing.
 *
 * M1-05 Context Projection has no fish handle method. Its production entry is
 * the provider-private, Session-Gate-checked
 *   handle.internal.projectForStep(payload) -> Promise<projection outcome>
 * (alias projectionForStep). It calls descriptor.contextForStep when the
 * caller passes a fish step payload without context, runs the recall service
 * read-only, and keeps per-session/per-turn turnState only in this closure.
 * The returned `text` is the provider-marked clue block ('' => do not inject).
 *
 * M15-01 curiosity_decay maintenance has no fish handle method either. The
 * provider-private entry is
 *   handle.internal.maintenance.runDecay(nowOrRequest) -> decay result
 * It requires a live owner:desk Session-Gate authorization (explicit
 * sessionId/context, or any currently bound authorized session), honours the
 * owner global pause, and never starts a timer. The scheduler runs on the
 * caller-supplied `now`; see src/services/curiosity-decay.mjs.
 *
 * M15-03 Indexer: a successful, non-replayed handle.write schedules a deferred
 * (setImmediate, single-flight/coalesced) post-commit indexer.catchUp(); the
 * write return is never blocked by it and an indexing failure never changes
 * the committed write result. handle.internal.index.whenIdle() awaits the
 * scheduled drain. The same gate also exposes
 *   handle.internal.maintenance.{runIndex,catchUpIndex,rebuildIndex,indexStatus,indexMetrics}
 * and the read-only candidate search `handle.internal.index.search(args)`
 * (FTS5 + keyword fallback; recall-service's own read path is unchanged).
 *
 * M15-05 Association / UnderstandingNote has no fish-contract method. Its
 * provider-private, Session-Gate-checked entries are
 *   handle.internal.associate(args)              -> step-one candidates
 *   handle.internal.record_understanding(args)   -> this turn's note
 * plus the `handle.internal.association` namespace (aliases, markCandidate,
 * state). All state is in-memory turn scope; nothing here writes canonical
 * rows or a Touch. A successful projectForStep with a new turn clears the
 * previous turn's candidates/notes.
 */

import { bindMetamemory } from '../services/metamemory-host.mjs';
import {
  HANDLE_METHODS,
  OWNER_DESK_CHANNEL,
  TRANSFER_METHODS,
} from '../contract/contract-shape.mjs';
import { isGlobalAutoPaused } from '../services/control-flags.mjs';
import { rebuildDerivedViews } from '../services/derived-views.mjs';
import { createIndexScheduler } from '../indexer/scheduler.mjs';
import { createProjectionRuntime } from './projection-runtime.mjs';
import { toIsoTime } from '../core/time.mjs';
import { loadDoNotMentionMatcher } from '../services/dnm.mjs';
import { stableStringify } from '../core/idempotency.mjs';
import { createHash } from 'node:crypto';
import { emitTelemetry } from '../telemetry/collector.mjs';
import { anchorStats, provenanceCoverage, touchSideEffects } from '../telemetry/metrics.mjs';
import { validateDependencyAutonomyResponse } from '../services/x08-sampling.mjs';
import { MemoryRuleError } from '../core/errors.mjs';

export const NOT_OWNER = 'NOT_OWNER';
const DEFAULT_TOP_K = 5;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isThenable(value) {
  return (
    value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function'
  );
}

function noteError(state, where, error) {
  state.lastError = `${where}: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * fish's own memory-provider.js calls `handle.bindSession(...).catch(warn)`
 * at two places (attach with existing sessions / claimed event), while the
 * M0 probe calls it synchronously. Return an object that has the sync result
 * fields AND is thenable (then/catch/finally are non-enumerable, so
 * Object.keys / JSON / deepEqual see just the result fields).
 */
function bindSessionResult(result) {
  if (!isPlainObject(result)) return result;
  const plain = { ...result };
  Object.defineProperties(plain, {
    then: {
      enumerable: false,
      value(onFulfilled, onRejected) {
        return Promise.resolve({ ...result }).then(onFulfilled, onRejected);
      },
    },
    catch: {
      enumerable: false,
      value(onRejected) {
        return Promise.resolve({ ...result }).catch(onRejected);
      },
    },
    finally: {
      enumerable: false,
      value(onFinally) {
        return Promise.resolve({ ...result }).finally(onFinally);
      },
    },
  });
  return plain;
}

function normalizeRecall(out) {
  const base = isPlainObject(out) ? out : {};
  return {
    ...base,
    ok: base.ok !== false,
    hits: Array.isArray(base.hits) ? base.hits : [],
    gaps: Array.isArray(base.gaps) ? base.gaps : [],
    files: Array.isArray(base.files) ? base.files : [],
    errors: Array.isArray(base.errors) ? base.errors : [],
  };
}

function emptyRecall() {
  return { ok: true, hits: [], gaps: [], files: [], errors: [] };
}

function deniedRecall(reason) {
  return {
    ok: false,
    hits: [],
    gaps: [],
    files: [],
    errors: [NOT_OWNER],
    reason,
  };
}

function failedRecall() {
  return { ok: false, hits: [], gaps: [], files: [], errors: ['UNAVAILABLE'] };
}

function invalidWrite(detail) {
  return { ok: false, code: 'INVALID', detail };
}

/** fish's step payload names its session in a few shapes; accept only strings. */
function sessionIdFromStepPayload(payload) {
  const candidates = [
    payload?.sessionId,
    payload?.session?.header?.id,
    payload?.session?.id,
    payload?.agent?.session?.header?.id,
    payload?.agent?.session?.id,
    payload?.context?.sessionId,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return null;
}

function projectionDenied(reason) {
  return {
    ok: false,
    code: NOT_OWNER,
    reason,
    mode: 'mixed',
    turnId: null,
    clues: [],
    text: '',
    shownRecordIds: [],
    shownQuestionIds: [],
    errors: [NOT_OWNER],
    truncated: false,
  };
}

/**
 * @param {{
 *   descriptor: Record<string, any>,
 *   gate: ReturnType<import('./session-gate.mjs').createSessionGate>,
 *   writeService: object,
 *   repository?: object | null,
 *   recallBridge?: object | null,
 *   controlService?: object | null,
 *   decayService?: object | null,
 *   touchService?: object | null,
 *   indexer?: object | null,
 *   associationService?: object | null,
 *   encounterService?: object | null,
 *   cleanupService?: object | null,
 *   settingsService?: object | null,
 *   contradictionService?: object | null,
 *   consolidateService?: object | null,
 *   consolidateGeneration?: (sessionId: string) => unknown,
 *   transferService?: object | null,
 *   maintenanceScheduler?: object | null,
 *   telemetry?: object | null,   // X-07 in-memory collector (optional)
 *   now?: Function | unknown,
 * }} deps
 */
export function createHandle(deps) {
  const {
    descriptor,
    manifest = null,
    gate,
    writeService,
    repository = null,
    recallBridge = null,
    controlService = null,
    decayService = null,
    touchService = null,
    indexer = null,
    associationService = null,
    encounterService = null,
    cleanupService = null,
    settingsService = null,
    contradictionService = null,
    evidenceLifecycleService = null,
    consolidateService = null,
    consolidateGeneration = null,
    transferService = null,
    maintenanceScheduler = null,
    eventLedgerService = null,
    shortTerm = null,
    metamemoryRank = null,
    metamemoryAssociationPolicy = 'legacy',
    clearShortTermNamespace = null,
    sensitiveCardService = null,
    telemetry = null,
    now,
  } = deps;
  // FM-05: the card store is created by the shared write service; allow an
  // explicit injection too. It is only ever swept, never exposed here.
  const cardSweepService = sensitiveCardService
    ?? (writeService && writeService.sensitiveCards) ?? null;
  // Monotonic authorization epoch. Binding changes and dispose advance it, so
  // an async read that started earlier cannot write state or return data after
  // the lifecycle changed. Re-check both the epoch and the live Session Gate
  // after every await (release/dispose must win over an in-flight read).
  const state = { disposed: false, disposeCount: 0, lastError: null, lastMaintenance: null, epoch: 0 };
  /** X-07: emit through an optional sink; must never affect a provider result. */
  function emitMetric(event) {
    emitTelemetry(telemetry, event);
  }

  /**
   * FM-11: the per-projection touch side-effect guard used to read every
   * record (SELECT *) before and after each projection. It now reads only
   * the five compared fields and a bounded, rotating sample of records via
   * Repository.findRecordTouchFields(). The after-read passes the sampled
   * ids back so both sides compare the same window even if rows are added.
   * This is sampled telemetry: it is bounded work, not a full-database proof.
   */
  const TOUCH_SAMPLE_SIZE = 24;
  let touchSampleOffset = 0;

  function touchFieldRows(rows) {
    const out = [];
    for (const record of Array.isArray(rows) ? rows : []) {
      if (!record || typeof record.id !== 'string' || record.id.length === 0) continue;
      out.push({
        recordId: record.id,
        lastTouchedAt: record.lastTouchedAt,
        touchCount: record.touchCount,
        curiosityState: record.curiosityState,
        touchKinds: record.touchKinds,
      });
    }
    return out;
  }

  function touchFieldSnapshot(options = null) {
    try {
      if (!repository) return [];
      const fixedIds = options && Array.isArray(options.ids) ? options.ids : null;
      if (fixedIds !== null) {
        if (fixedIds.length === 0) return [];
        if (typeof repository.findRecordTouchFields === 'function') {
          return touchFieldRows(repository.findRecordTouchFields({ ids: fixedIds }));
        }
        if (typeof repository.findRecords !== 'function') return [];
        const wanted = new Set(fixedIds);
        const rows = repository.findRecords({}) ?? [];
        return touchFieldRows(rows.filter((record) => wanted.has(record?.id)));
      }
      if (typeof repository.findRecordTouchFields === 'function') {
        let rows = repository.findRecordTouchFields({
          limit: TOUCH_SAMPLE_SIZE,
          offset: touchSampleOffset,
        });
        if ((!Array.isArray(rows) || rows.length === 0) && touchSampleOffset > 0) {
          touchSampleOffset = 0;
          rows = repository.findRecordTouchFields({ limit: TOUCH_SAMPLE_SIZE, offset: 0 });
        }
        touchSampleOffset += TOUCH_SAMPLE_SIZE;
        return touchFieldRows(rows);
      }
      // Repository-shaped fakes without the narrow reader: fall back to the
      // domain API, but still bound the sample locally.
      if (typeof repository.findRecords !== 'function') return [];
      const offset = touchSampleOffset;
      touchSampleOffset += TOUCH_SAMPLE_SIZE;
      let rows = repository.findRecords({ limit: TOUCH_SAMPLE_SIZE, offset });
      if ((!Array.isArray(rows) || rows.length === 0) && offset > 0) {
        touchSampleOffset = TOUCH_SAMPLE_SIZE;
        rows = repository.findRecords({ limit: TOUCH_SAMPLE_SIZE, offset: 0 });
      }
      return touchFieldRows((Array.isArray(rows) ? rows : []).slice(0, TOUCH_SAMPLE_SIZE));
    } catch {
      return [];
    }
  }

  /**
   * Emit one touch_side_effects_check per real projectForStep. `count` is the
   * number of violated fields/records (changed touch fields + added + removed
   * records); `value` is the number of checked records. Never throws into the
   * projection path.
   */
  function noteProjectionSideEffects(before, sessionId, turnId) {
    if (!Array.isArray(before)) return;
    try {
      const beforeIds = before
        .map((record) => record?.recordId)
        .filter((recordId) => typeof recordId === 'string' && recordId.length > 0);
      const after = beforeIds.length === 0 ? [] : touchFieldSnapshot({ ids: beforeIds });
      const diff = touchSideEffects(before, after);
      const changed = diff.touch_side_effects
        + diff.addedRecordIds.length + diff.removedRecordIds.length;
      const joinTurnId = typeof turnId === 'string' && turnId.length > 0 ? turnId : null;
      const checkId = joinTurnId ?? (typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null);
      if (checkId === null) return;
      emitMetric({
        metric: 'touch_side_effects_check',
        checkId,
        ...(joinTurnId === null ? {} : { turnId: joinTurnId }),
        outcome: changed === 0 ? 'ok' : 'failed',
        count: changed,
        value: diff.checkedRecords,
      });
    } catch {
      // telemetry must never affect the projection result
    }
  }
  // M15-03: auto catch-up is deferred (next event-loop turn) and single-flight;
  // failures are surfaced through onError -> handle.lastError as well as the
  // indexer's aw_meta/index_failed audit rows.
  const indexScheduler = indexer && typeof indexer.catchUp === 'function'
    ? createIndexScheduler({
        indexer,
        onError: (error) => {
          noteError(state, 'index.autoCatchUp', error);
        },
      })
    : null;
  // M1-05 production wiring: per-session/per-turn projection state lives only
  // in this handle closure. The only input of record clues is the read-only
  // recall port; no touch / no persistence happens here.
  const projectionRuntime = createProjectionRuntime({
    recallPort: recallBridge,
    store: repository,
    ...(now === undefined ? {} : { now }),
    sanitizeMemory:
      typeof descriptor.sanitizeMemory === 'function' ? descriptor.sanitizeMemory : undefined,
  });
  /** Sessions whose turn-scope association state belongs to this handle. */
  const associationSessions = new Set();

  function authorize(args) {
    if (state.disposed) return { allowed: false, reason: 'disposed' };
    if (transferService && typeof transferService.isFrozen === 'function') {
      try {
        if (transferService.isFrozen()) return { allowed: false, reason: 'transfer-frozen' };
      } catch {
        // An unreadable transfer journal must fail closed like other gates.
        return { allowed: false, reason: 'transfer-frozen' };
      }
    }
    return gate.authorize(args?.sessionId, args?.context);
  }

  /** Owner-only global-pause read for exposed control/settings; unauthorized callers always get `false`. */
  function controlGloballyPaused(args = {}) {
    try {
      const verdict = authorize(isPlainObject(args) ? args : {});
      if (!verdict.allowed) return false;
      return controlService && typeof controlService.isGloballyPaused === 'function'
        ? controlService.isGloballyPaused() === true
        : isGlobalAutoPaused(repository);
    } catch {
      return false;
    }
  }

  /** Full runtime authorization check used after an await (gate + pause + epoch). */
  function stillAuthorized(args, epochAtStart) {
    if (state.disposed) return { allowed: false, reason: 'disposed' };
    if (state.epoch !== epochAtStart) return { allowed: false, reason: 'epoch-changed' };
    const verdict = authorize(args);
    if (!verdict.allowed) return verdict;
    if (isGlobalAutoPaused(repository)) return { allowed: false, reason: 'global-paused' };
    return { allowed: true };
  }

  function deniedWrite(verdict) {
    return { ok: false, code: NOT_OWNER, reason: verdict.reason };
  }

  // ---------------------------------------------------------------------
  // status — synchronous by contract (fish reads status().connected
  // synchronously in several places).
  // ---------------------------------------------------------------------
  function status() {
    if (state.disposed) {
      return state.lastError ? { connected: false, lastError: state.lastError } : { connected: false };
    }
    let connected = false;
    try {
      connected = Boolean(descriptor.isEnabled()) && !descriptor.isPaused();
      if (repository && typeof repository.isOpen === 'boolean') {
        connected = connected && repository.isOpen;
      }
    } catch (error) {
      noteError(state, 'status', error);
    }
    return state.lastError ? { connected, lastError: state.lastError } : { connected };
  }

  // ---------------------------------------------------------------------
  // Session binding
  // ---------------------------------------------------------------------
  function bindSession(sessionId, context) {
    let result;
    try {
      result = gate.bind(sessionId, context);
    } catch (error) {
      noteError(state, 'bindSession', error);
      result = {
        ok: false,
        code: NOT_OWNER,
        bound: false,
        reason: 'gate-error',
      };
    }
    // Any bind attempt may change/replace/remove the binding (including a
    // failed rebind, which gate.bind makes fail-closed). Invalidate async
    // reads that were authorized against the previous lifecycle.
    state.epoch += 1;
    if (result?.ok !== true) shortTerm?.clearSession(sessionId);
    return bindSessionResult(result);
  }

  function releaseSession(sessionId) {
    try {
      const result = gate.release(sessionId);
      state.epoch += 1;
      // turn-scope projection state is not a memory: release drops it too.
      projectionRuntime.reset(sessionId);
      shortTerm?.clearSession(sessionId);
      choiceReceipts.clear();
      if (associationService && typeof associationService.resetSession === 'function') {
        associationService.resetSession(sessionId, descriptor.ownerId);
      }
      associationSessions.delete(sessionId);
      return result;
    } catch (error) {
      noteError(state, 'releaseSession', error);
      return { released: false };
    }
  }

  // ---------------------------------------------------------------------
  // recall / read — gate first, then delegate to the M1-05 recall port.
  // The fallback is an empty success and writes nothing (no touch).
  // ---------------------------------------------------------------------
  function recall(args = {}) {
    if (!isPlainObject(args)) return deniedRecall('invalid-args');
    const verdict = authorize(args);
    if (!verdict.allowed) return deniedRecall(verdict.reason);
    // M1-06 owner global pause: fail closed before any recall port (even a
    // custom injected port) is consulted. The recall service reads the same
    // flag itself for direct callers.
    if (isGlobalAutoPaused(repository)) return deniedRecall('global-paused');
    const epochAtStart = state.epoch;

    const binding = gate.getBinding(args.sessionId);
    const request = {
      ...args,
      channelId: OWNER_DESK_CHANNEL,
      topK:
        Number.isInteger(args.topK) && args.topK >= 0 ? args.topK : DEFAULT_TOP_K,
      projection:
        args.context && typeof args.context === 'object' && args.context.projection !== undefined
          ? args.context.projection
          : (binding?.projection ?? null),
      binding: binding ? { ...binding } : null,
    };
    try {
      if (!recallBridge) return emptyRecall();
      const out = recallBridge.recall(request);
      if (isThenable(out)) {
        return Promise.resolve(out).then(
          (value) => {
            const post = stillAuthorized(args, epochAtStart);
            if (!post.allowed) return deniedRecall(post.reason);
            // G1: the next owner:desk round is a lazy maintenance opportunity.
            // It is throttled by aw_meta, runs synchronously after the recall
            // result is taken, and never alters the returned recall value.
            autoMaintenanceAfterRound(args);
            return normalizeRecall(value);
          },
          (error) => {
            const post = stillAuthorized(args, epochAtStart);
            if (!post.allowed) return deniedRecall(post.reason);
            noteError(state, 'recall', error);
            return failedRecall();
          },
        );
      }
      const post = stillAuthorized(args, epochAtStart);
      if (!post.allowed) return deniedRecall(post.reason);
      autoMaintenanceAfterRound(args);
      return normalizeRecall(out);
    } catch (error) {
      noteError(state, 'recall', error);
      return failedRecall();
    }
  }

  function read(args = {}) {
    if (!isPlainObject(args)) return null;
    const verdict = authorize(args);
    if (!verdict.allowed) return null;
    if (isGlobalAutoPaused(repository)) return null;
    const epochAtStart = state.epoch;
    if (typeof args.id !== 'string' || args.id.length === 0) return null;

    const binding = gate.getBinding(args.sessionId);
    const request = {
      ...args,
      channelId: OWNER_DESK_CHANNEL,
      projection:
        args.context && typeof args.context === 'object' && args.context.projection !== undefined
          ? args.context.projection
          : (binding?.projection ?? null),
      binding: binding ? { ...binding } : null,
    };
    try {
      if (!recallBridge || typeof recallBridge.read !== 'function') return null;
      const out = recallBridge.read(request);
      if (isThenable(out)) {
        return Promise.resolve(out).then(
          (value) => (stillAuthorized(args, epochAtStart).allowed ? (value ?? null) : null),
          (error) => {
            noteError(state, 'read', error);
            return null;
          },
        );
      }
      if (!stillAuthorized(args, epochAtStart).allowed) return null;
      return out ?? null;
    } catch (error) {
      noteError(state, 'read', error);
      return null;
    }
  }

  // ---------------------------------------------------------------------
  // M1-05 Context Projection — provider-private per-turn injection path.
  // fish 1.4.7 has no provider injection hook, so this optional
  // handle.internal.projectForStep(payload) is the production entry: a host
  // pre-step hook passes the fish step payload (or explicit sessionId/context
  // + cue) and injects the returned `text` as its own provider-marked block.
  // The Session Gate and global pause are re-checked on every call. All
  // turn state stays in this handle closure; no touch / no write.
  // ---------------------------------------------------------------------
  function noteProjectedTurn(sessionId, outcome, callbacks = []) {
    if (!outcome || outcome.ok !== true) return outcome;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return outcome;
    associationSessions.add(sessionId);
    if (associationService && typeof associationService.beginTurn === 'function') {
      try {
        associationService.beginTurn(sessionId, outcome.turnId ?? null, outcome.mode, descriptor.ownerId);
      } catch (error) {
        noteError(state, 'association.beginTurn', error);
      }
    }
    // X-07: record admitted callbacks and callbacks the projection dropped.
    // (No prose: only record ids, turnId and mode.)
    const turnId = typeof outcome.turnId === 'string' && outcome.turnId.length > 0
      ? outcome.turnId
      : null;
    const mode = typeof outcome.mode === 'string' ? outcome.mode : null;
    const admitted = new Set();
    for (const clue of Array.isArray(outcome.clues) ? outcome.clues : []) {
      if (!clue || clue.kind !== 'callback') continue;
      const recordId = typeof clue.recordId === 'string'
        ? clue.recordId
        : (typeof clue.id === 'string' ? clue.id : null);
      if (recordId === null) continue;
      admitted.add(recordId);
      emitMetric({
        metric: 'callback_admitted',
        recordId,
        ...(turnId === null ? {} : { turnId }),
        ...(mode === null ? {} : { mode }),
      });
    }
    for (const item of Array.isArray(callbacks) ? callbacks : []) {
      const record = item && typeof item === 'object' ? (item.record ?? item) : null;
      const recordId = record && typeof record.id === 'string' ? record.id : null;
      if (recordId === null || admitted.has(recordId)) continue;
      emitMetric({
        metric: 'callback_dropped',
        recordId,
        ...(turnId === null ? {} : { turnId }),
        ...(mode === null ? {} : { mode }),
      });
    }
    return outcome;
  }

  /**
   * M15-05 -> Context Projection callbacks (real provider path).
   *
   * The association engine's turn-scope candidates become the Projection's
   * `callbacks` input. Only the CURRENT authoritative named turn is eligible
   * (a previous turn's candidates are cleared by beginTurn anyway), and only
   * still-`suggested` candidates are offered. The Projection itself applies
   * its own hard filters (DNM / recordFilter / state / pause) and the mode
   * callback allowance (task=0, mixed/companion<=1 per turn), so this helper
   * never widens visibility or the quota. It only returns {record, matchedWhy}
   * callback items; candidate status is NOT changed by merely being shown.
   */
  function associationCallbacksFor(sessionId, turnId) {
    if (!associationService || typeof associationService.getTurnState !== 'function') return [];
    if (typeof sessionId !== 'string' || sessionId.length === 0) return [];
    if (typeof turnId !== 'string' || turnId.length === 0) return [];
    let current = null;
    try {
      current = associationService.getTurnState(sessionId, descriptor.ownerId);
    } catch {
      return [];
    }
    if (!current || current.turnId !== turnId || !Array.isArray(current.candidates)) return [];
    const callbacks = [];
    for (const candidate of current.candidates) {
      if (!candidate || candidate.status !== 'suggested') continue;
      const targetId = candidate.targetMemoryId;
      if (typeof targetId !== 'string' || targetId.length === 0) continue;
      let record = null;
      try {
        record = repository && typeof repository.getRecord === 'function'
          ? repository.getRecord(targetId)
          : null;
      } catch {
        record = null;
      }
      if (!record) continue;
      callbacks.push({
        record,
        ...(typeof candidate.why === 'string' ? { matchedWhy: candidate.why } : {}),
      });
    }
    return callbacks;
  }

  // Host-side audience checks can await after projection returns. The
  // projection object itself is an unforgeable in-process receipt for the
  // exact session/epoch; validate it again immediately before injection.
  const projectionReceipts = new WeakMap();
  function rememberProjection(outcome, sessionId, context, epoch) {
    if (outcome?.ok === true) projectionReceipts.set(outcome, { sessionId, context, epoch });
    return outcome;
  }
  function validateProjection(outcome) {
    const proof = outcome && typeof outcome === 'object' ? projectionReceipts.get(outcome) : null;
    if (!proof) return false;
    if (!stillAuthorized({ sessionId: proof.sessionId, context: proof.context }, proof.epoch).allowed) return false;
    const current = projectionRuntime.getTurn(proof.sessionId);
    return (current?.turnId ?? null) === (outcome.turnId ?? null);
  }

  function projectForStep(payload = {}) {
    if (!isPlainObject(payload)) return projectionDenied('invalid-args');
    if (state.disposed) return projectionDenied('disposed');

    let context = isPlainObject(payload.context) ? payload.context : null;
    let projection = payload.projection !== undefined ? payload.projection : null;
    // Use fish's read-only contextForStep when given a fish-shaped step
    // payload without explicit context: it returns {...context, projection}.
    if (context === null && typeof descriptor.contextForStep === 'function') {
      try {
        const fromDescriptor = descriptor.contextForStep(payload);
        if (isPlainObject(fromDescriptor)) context = fromDescriptor;
      } catch {
        // fall through: authorization still uses the binding and ledger
      }
    }
    if (projection === null && context && context.projection !== undefined) {
      projection = context.projection;
    }

    const sessionId = sessionIdFromStepPayload(payload)
      ?? (context && typeof context.sessionId === 'string' ? context.sessionId : null);
    const verdict = gate.authorize(sessionId, context ?? undefined);
    if (!verdict.allowed) return projectionDenied(verdict.reason);
    if (isGlobalAutoPaused(repository)) return projectionDenied('global-paused');
    const epochAtStart = state.epoch;
    // X-07 touch_side_effects: before/after touch-field snapshot around this
    // real projection step (only when telemetry is configured).
    const sideEffectBefore = telemetry ? touchFieldSnapshot() : null;

    // The turn identity is authoritative only when it comes from fish's
    // read-only projection (directly or via descriptor.contextForStep); a
    // caller-supplied payload.turnId alone must not switch/clear turn state.
    const authoritativeTurnId = projection && typeof projection === 'object'
      && typeof projection.turnId === 'string' && projection.turnId.length > 0
      ? projection.turnId
      : null;
    const associationCallbacks = associationCallbacksFor(sessionId, authoritativeTurnId);
    let callbacks = Array.isArray(payload.callbacks) ? [...payload.callbacks] : [];
    if (associationCallbacks.length > 0) {
      const seen = new Set();
      for (const item of callbacks) {
        const id = item && typeof item === 'object' ? (item.record?.id ?? item.id) : null;
        if (typeof id === 'string') seen.add(id);
      }
      for (const item of associationCallbacks) {
        if (seen.has(item.record.id)) continue;
        callbacks.push(item);
        seen.add(item.record.id);
      }
    }
    const request = {
      ...payload,
      sessionId,
      ...(context === null ? {} : { context }),
      projection: projection ?? null,
      turnId: authoritativeTurnId,
      ...(Array.isArray(payload.callbacks) || associationCallbacks.length > 0
        ? { callbacks }
        : {}),
    };
    try {
      // The projection runtime awaits the recall source before mutating its
      // turn state. Pass the same lifecycle guard so a stale continuation
      // neither writes turnStates nor returns projection text/clues.
      const out = projectionRuntime.projectForStep(
        request,
        () => stillAuthorized({ sessionId, context: context ?? undefined }, epochAtStart).allowed,
      );
      if (isThenable(out)) {
        return Promise.resolve(out).then(
          (value) => {
            const post = stillAuthorized({ sessionId, context: context ?? undefined }, epochAtStart);
            if (!post.allowed) return projectionDenied(post.reason);
            noteProjectionSideEffects(sideEffectBefore, sessionId, value?.turnId ?? authoritativeTurnId);
            return rememberProjection(noteProjectedTurn(sessionId, value, callbacks), sessionId, context, epochAtStart);
          },
          (error) => {
            noteError(state, 'projectForStep', error);
            return projectionUnavailable('projection failed');
          },
        );
      }
      const post = stillAuthorized({ sessionId, context: context ?? undefined }, epochAtStart);
      if (!post.allowed) return projectionDenied(post.reason);
      noteProjectionSideEffects(sideEffectBefore, sessionId, out?.turnId ?? authoritativeTurnId);
      return rememberProjection(noteProjectedTurn(sessionId, out, callbacks), sessionId, context, epochAtStart);
    } catch (error) {
      noteError(state, 'projectForStep', error);
      return projectionUnavailable('projection failed');
    }
  }

  function projectionUnavailable(detail) {
    return {
      ok: false,
      code: 'UNAVAILABLE',
      detail,
      mode: 'mixed',
      turnId: null,
      clues: [],
      text: '',
      shownRecordIds: [],
      shownQuestionIds: [],
      errors: ['UNAVAILABLE'],
      truncated: false,
    };
  }

  // ---------------------------------------------------------------------
  // M15-02 curiosity_touch — provider-private tool path (assocweave_touch).
  //
  // There is no fish 1.4.7 host dispatch for provider tools yet. The optional
  // provider-private surface is:
  //   handle.internal.curiosity_touch(args) / .curiosityTouch(args)
  //   handle.internal.assocweave_touch(args) : the manifest.tools name
  //   handle.internal.tools.assocweave_touch(args)
  // All are the same gated function. The caller (host wrapper) supplies
  // sessionId/context; the args are her tool fields (recordId, via, success,
  // sourceRef, inquiryId?, evidenceId?, associationId?, attemptId, turnId?).
  // The provider derives this turn's injectedRecordIds from the projection
  // runtime's shownRecordIds and its inquiryIds/evidenceIds from the
  // turn-context registry — caller-supplied copies are overwritten so they
  // cannot widen the check.
  // ---------------------------------------------------------------------
  function touchDenied(reason) {
    return { ok: false, code: NOT_OWNER, reason, applied: false, replayed: false };
  }

  function touchUnavailable(detail) {
    return { ok: false, code: 'UNAVAILABLE', detail, applied: false, replayed: false };
  }

  function curiosityTouch(args = {}) {
    if (!isPlainObject(args)) return touchUnavailable('touch expects an object argument');
    if (state.disposed) return touchDenied('disposed');
    const verdict = gate.authorize(args.sessionId, args.context);
    if (!verdict.allowed) return touchDenied(verdict.reason);
    if (isGlobalAutoPaused(repository)) return touchDenied('global-paused');
    if (!touchService || typeof touchService.curiosityTouch !== 'function') {
      return touchUnavailable('touch service is not configured');
    }

    try {
      // Provider-owned "this turn": the most recent projected turn for this
      // session. A caller-supplied turnId is only an echo — it must NOT be
      // able to point at an empty/older state and thereby clear shownRecordIds.
      const turn = projectionRuntime.getTurn(args.sessionId);
      const authoritativeTurnId = turn ? turn.turnId : null;
      const request = {
        ...args,
        sessionId: args.sessionId,
        // touch's turnId comes only from the provider's authoritative context.
        turnId: authoritativeTurnId,
        // Provider-owned turn context wins over any caller-provided lists.
        injectedRecordIds: turn ? turn.shownRecordIds : [],
        inquiryIds: turn ? turn.inquiryIds : [],
        evidenceIds: turn ? turn.evidenceIds : [],
        // Do not let a caller-supplied turnContext union extra forged ids
        // into the provider-owned context above (normalizedContext merges).
        turnContext: undefined,
      };
      let beforeTouch = null;
      try {
        beforeTouch = repository && typeof repository.getRecord === 'function'
          ? repository.getRecord(args.recordId)
          : null;
      } catch {
        beforeTouch = null;
      }
      const out = touchService.curiosityTouch(request);
      if (isThenable(out)) return touchUnavailable('touch service must be synchronous');
      if (out && out.applied === true && out.replayed !== true && typeof out.recordId === 'string') {
        emitMetric({
          metric: 'touch_applied',
          recordId: out.recordId,
          ...(typeof out.touchId === 'string' ? { touchId: out.touchId } : {}),
          ...(typeof out.via === 'string' ? { via: out.via } : {}),
          ...(typeof out.attestation === 'string' ? { attestation: out.attestation } : {}),
          ...(beforeTouch && typeof beforeTouch.curiosityState === 'string'
            ? { fromState: beforeTouch.curiosityState }
            : {}),
          ...(typeof out.curiosityState === 'string' ? { toState: out.curiosityState } : {}),
          ...(typeof authoritativeTurnId === 'string' && authoritativeTurnId.length > 0
            ? { turnId: authoritativeTurnId }
            : {}),
        });
      }
      return out;
    } catch (error) {
      noteError(state, 'curiosity_touch', error);
      return touchUnavailable(error?.message ?? String(error));
    }
  }

  /**
   * M15-02: register this turn's real inquiry/evidence ids. G3 wiring: a
   * successful handle.write begin_inquiry / record_evidence (and the
   * handle.internal aliases, which route through the same write()) now calls
   * afterInquirySuccess() automatically, so the provider-owned context is
   * populated without a manual noteTurnContext. This provider-private entry
   * stays available for explicit/test registration. Does not persist
   * anything; the same in-memory turn context gates explore.
   */
  function noteTurnContext(args = {}) {
    if (!isPlainObject(args)) return { ok: false, code: 'INVALID', detail: 'args must be an object' };
    if (state.disposed) return touchDenied('disposed');
    const verdict = gate.authorize(args.sessionId, args.context);
    if (!verdict.allowed) return touchDenied(verdict.reason);
    if (isGlobalAutoPaused(repository)) return touchDenied('global-paused');
    const context = isPlainObject(args.context) ? args.context : null;
    const turnId = args.turnId ?? context?.projection?.turnId ?? null;
    const turn = projectionRuntime.addTurnContext(args.sessionId, turnId, {
      inquiryIds: args.inquiryIds,
      evidenceIds: args.evidenceIds,
    });
    if (!turn) return { ok: false, code: 'INVALID', detail: 'sessionId is required' };
    return { ok: true, ...turn };
  }

  /**
   * G3 — M15-09 -> M15-02 / M15-05 production wiring.
   *
   * Called only after the gated write() returned ok for begin_inquiry /
   * record_evidence:
   *   - add the new inquiryId / evidenceId to the provider-owned turn
   *     context (the current authoritative projected turn; addTurnContext
   *     never creates/replaces shown state);
   *   - advance the turn's association candidate(s) to `searched`: the
   *     explicitly named associationCandidateId when supplied, otherwise
   *     every candidate the current turn already `followed`.
   * Both are in-memory turn-scope only and never throw into the write result.
   */
  function afterInquirySuccess(action, args, out) {
    if (!isPlainObject(args)) return;
    const sessionId = args.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;

    const additions = {};
    if (action === 'begin_inquiry' && typeof out?.inquiryId === 'string' && out.inquiryId.length > 0) {
      additions.inquiryIds = [out.inquiryId];
    }
    if (action === 'record_evidence' && typeof out?.evidenceId === 'string' && out.evidenceId.length > 0) {
      additions.evidenceIds = [out.evidenceId];
    }
    if (additions.inquiryIds !== undefined || additions.evidenceIds !== undefined) {
      try {
        // addTurnContext(sessionId, undefined, ...) targets the current
        // authoritative projected turn (or the null-turn context) and never
        // switches/clears the shown-record state.
        projectionRuntime.addTurnContext(sessionId, undefined, additions);
      } catch {
        // turn-context bookkeeping must never undo a committed inquiry row
      }
    }

    if (!associationService || typeof associationService.markCandidate !== 'function') return;
    let state = null;
    try {
      state = typeof associationService.getTurnState === 'function'
        ? associationService.getTurnState(sessionId, descriptor.ownerId)
        : null;
    } catch {
      state = null;
    }
    if (!state) return;

    const explicitCandidateId = (isPlainObject(args.request)
      && typeof args.request.associationCandidateId === 'string'
      && args.request.associationCandidateId.length > 0)
      ? args.request.associationCandidateId
      : (typeof args.associationCandidateId === 'string' && args.associationCandidateId.length > 0
        ? args.associationCandidateId
        : null);
    const targetIds = [];
    if (explicitCandidateId !== null) {
      targetIds.push(explicitCandidateId);
    } else if (Array.isArray(state.candidates)) {
      for (const candidate of state.candidates) {
        if (candidate && candidate.status === 'followed') targetIds.push(candidate.id);
      }
    }
    for (const candidateId of targetIds) {
      try {
        associationService.markCandidate({
          candidateId,
          status: 'searched',
          sessionId,
          ownerId: descriptor.ownerId,
          channelId: OWNER_DESK_CHANNEL,
          turnId: state.turnId ?? null,
        });
      } catch {
        // an invalid transition (e.g. dropped candidate) is simply not marked
      }
    }
  }

  /**
   * G3 M15-09: the only trusted trigger for provider-facing begin_inquiry is
   * the provider's own automatic one. A caller's `manual` claim is ignored
   * (conservatively normalised to interest-gate); revisit is already an
   * automatic trigger; an unknown value is left for the service to reject.
   */
  function normalizeInquiryTrigger(raw) {
    if (raw === undefined || raw === null || raw === 'manual') return 'interest-gate';
    return raw;
  }

  function getTurnContext(args = {}) {
    if (!isPlainObject(args) || state.disposed) return null;
    const verdict = gate.authorize(args.sessionId, args.context);
    if (!verdict.allowed) return null;
    const context = isPlainObject(args.context) ? args.context : null;
    const turnId = args.turnId ?? context?.projection?.turnId ?? null;
    return projectionRuntime.getTurn(args.sessionId, turnId);
  }

  // ---------------------------------------------------------------------
  // M15-05 Association / UnderstandingNote — provider-private, gated,
  // turn-scope only (the state lives in associationService closure memory).
  //
  //   handle.internal.associate(args)             design `associate`
  //   handle.internal.record_understanding(args) design `record_understanding`
  //   handle.internal.association.{associate, recordUnderstanding}
  //
  // The Session Gate, disposed, and owner global pause are re-checked just
  // like the other provider-private entries. The provider supplies this
  // turn's shown record ids (as sourceRecordIds / excludeRecordIds) and the
  // projection turn id; a caller-supplied turnId is only a fallback when no
  // projected turn exists. Nothing here writes canonical rows or a Touch.
  // ---------------------------------------------------------------------
  function associationDenied(reason) {
    return { ok: false, code: NOT_OWNER, reason, candidates: [], replayed: false };
  }

  function associationUnavailable(detail) {
    return { ok: false, code: 'UNAVAILABLE', detail, candidates: [], replayed: false };
  }

  function associationTurnOf(args) {
    const turn = projectionRuntime.getTurn(args.sessionId);
    const fromProjection = turn?.turnId
      ?? (typeof args.context?.projection?.turnId === 'string'
        ? args.context.projection.turnId
        : null);
    const turnId = fromProjection
      ?? (typeof args.turnId === 'string' && args.turnId.length > 0 ? args.turnId : null);
    return { turn, turnId };
  }

  function associate(args = {}) {
    if (!isPlainObject(args)) {
      return { ok: false, code: 'INVALID', detail: 'associate expects an object argument', candidates: [], replayed: false };
    }
    if (state.disposed) return associationDenied('disposed');
    const verdict = gate.authorize(args.sessionId, args.context);
    if (!verdict.allowed) return associationDenied(verdict.reason);
    if (isGlobalAutoPaused(repository)) return associationDenied('global-paused');
    if (!associationService || typeof associationService.associate !== 'function') {
      return associationUnavailable('association service is not configured');
    }
    try {
      const { turn, turnId } = associationTurnOf(args);
      const shown = Array.isArray(turn?.shownRecordIds) ? turn.shownRecordIds : [];
      const sourceRecordIds = [
        ...new Set([
          ...(Array.isArray(args.sourceRecordIds) ? args.sourceRecordIds : []),
          ...shown,
        ]),
      ];
      const excludeRecordIds = [
        ...new Set([
          ...(Array.isArray(args.excludeRecordIds) ? args.excludeRecordIds : []),
          ...shown,
        ]),
      ];
      const request = {
        ...args,
        sessionId: args.sessionId,
        ownerId: descriptor.ownerId,
        channelId: OWNER_DESK_CHANNEL,
        sourceRecordIds,
        excludeRecordIds,
        ...(turnId === null ? {} : { turnId }),
      };
      // The turn mode belongs to beginTurn/projectForStep only.
      delete request.mode;
      const out = associationService.associate(request);
      if (isThenable(out)) return associationUnavailable('association service must be synchronous');
      if (typeof args.sessionId === 'string' && args.sessionId.length > 0) {
        associationSessions.add(args.sessionId);
      }
      return out;
    } catch (error) {
      noteError(state, 'associate', error);
      return associationUnavailable(error?.message ?? String(error));
    }
  }

  function recordUnderstanding(args = {}) {
    if (!isPlainObject(args)) {
      return { ok: false, code: 'INVALID', detail: 'record_understanding expects an object argument', replayed: false };
    }
    if (state.disposed) return associationDenied('disposed');
    const verdict = gate.authorize(args.sessionId, args.context);
    if (!verdict.allowed) return associationDenied(verdict.reason);
    if (isGlobalAutoPaused(repository)) return associationDenied('global-paused');
    if (!associationService || typeof associationService.recordUnderstanding !== 'function') {
      return associationUnavailable('association service is not configured');
    }
    try {
      const { turnId } = associationTurnOf(args);
      const request = {
        ...args,
        sessionId: args.sessionId,
        ownerId: descriptor.ownerId,
        // M15-07 review fix: a caller-supplied top-level channelId must never
        // weaken DNM scope. The Session Gate validates context.channelId; the
        // provider-owned channel is always owner:desk.
        channelId: OWNER_DESK_CHANNEL,
        ...(turnId === null ? {} : { turnId }),
      };
      delete request.mode;
      const out = associationService.recordUnderstanding(request);
      if (isThenable(out)) return associationUnavailable('association service must be synchronous');
      if (typeof args.sessionId === 'string' && args.sessionId.length > 0) {
        associationSessions.add(args.sessionId);
      }
      // X-07: a successful, non-replay record_understanding is the real
      // "she said it" seam (association candidate: suggested -> mentioned /
      // followed). hit = followed (she pursued / adopted it); not an owner
      // annotation. Only ids/enums, never herWords.
      if (out && out.ok === true && out.replayed !== true
          && typeof out.candidateId === 'string' && out.candidateId.length > 0) {
        emitMetric({
          metric: 'callback_said',
          callbackId: out.candidateId,
          ...(typeof out.turnId === 'string' && out.turnId.length > 0
            ? { turnId: out.turnId }
            : {}),
          hit: out.status === 'followed',
        });
      }
      return out;
    } catch (error) {
      noteError(state, 'record_understanding', error);
      return associationUnavailable(error?.message ?? String(error));
    }
  }

  function associationMarkCandidate(args = {}) {
    if (!isPlainObject(args)) {
      return { ok: false, code: 'INVALID', detail: 'markCandidate expects an object argument' };
    }
    if (state.disposed) return associationDenied('disposed');
    const verdict = gate.authorize(args.sessionId, args.context);
    if (!verdict.allowed) return associationDenied(verdict.reason);
    if (isGlobalAutoPaused(repository)) return associationDenied('global-paused');
    if (!associationService || typeof associationService.markCandidate !== 'function') {
      return associationUnavailable('association service is not configured');
    }
    try {
      const { turnId } = associationTurnOf(args);
      return associationService.markCandidate({
        ...args,
        sessionId: args.sessionId,
        ownerId: descriptor.ownerId,
        channelId: OWNER_DESK_CHANNEL,
        ...(turnId === null ? {} : { turnId }),
      });
    } catch (error) {
      noteError(state, 'association.markCandidate', error);
      return associationUnavailable(error?.message ?? String(error));
    }
  }

  function associationState(args = {}) {
    if (!isPlainObject(args) || state.disposed) return null;
    const verdict = gate.authorize(args.sessionId, args.context);
    if (!verdict.allowed) return null;
    if (!associationService || typeof associationService.getTurnState !== 'function') return null;
    return associationService.getTurnState(args.sessionId, descriptor.ownerId);
  }

  // ---------------------------------------------------------------------
  // M2-03 export / delete cleanup / backup rotation — provider-private and
  // owner-gated. Every entry re-checks THIS handle's Session Gate (the same
  // authorize the M1-06 control plane uses). These are governance/control
  // plane actions, so a global pause does NOT block them (control stays
  // usable); automatic read/write remains blocked elsewhere.
  //
  // Caller-supplied `channelId` is never trusted: the gate-validated
  // context.channelId is what the cleanup service sees. Backup directory and
  // file prefix are fixed by the provider (`options.backupDirectory`), never
  // by the request: a request `directory`/`prefix` is discarded so an owner
  // call cannot write/rotate outside the configured backup root.
  // ---------------------------------------------------------------------
  function cleanupGate(args) {
    if (!isPlainObject(args)) {
      return { error: { ok: false, code: 'INVALID', detail: 'cleanup entry expects an object argument' } };
    }
    if (state.disposed) return { error: { ok: false, code: NOT_OWNER, reason: 'disposed' } };
    const verdict = gate.authorize(args.sessionId, args.context);
    if (!verdict.allowed) return { error: { ok: false, code: NOT_OWNER, reason: verdict.reason } };
    if (!cleanupService) {
      return { error: { ok: false, code: 'UNAVAILABLE', detail: 'cleanup service is not configured' } };
    }
    return { args };
  }

  function cleanupRequestOf(args) {
    const req = { ...args };
    delete req.channelId;
    if (isPlainObject(req.context) && typeof req.context.channelId === 'string') {
      req.channelId = req.context.channelId;
    }
    return req;
  }

  function cleanupBackupRequestOf(args) {
    const req = cleanupRequestOf(args);
    delete req.directory;
    delete req.prefix;
    return req;
  }

  function cleanupExportData(args = {}) {
    const gated = cleanupGate(args);
    if (gated.error) return { ...gated.error, records: [], count: 0 };
    try {
      const out = cleanupService.exportData(cleanupRequestOf(gated.args));
      if (isThenable(out)) {
        return { ok: false, code: 'UNAVAILABLE', detail: 'cleanup service must be synchronous', records: [], count: 0 };
      }
      return out;
    } catch (error) {
      noteError(state, 'cleanup.exportData', error);
      return { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error), records: [], count: 0 };
    }
  }

  function cleanupCreateBackup(args = {}) {
    const gated = cleanupGate(args);
    if (gated.error) return { ...gated.error, file: null };
    try {
      const out = cleanupService.createBackup(cleanupBackupRequestOf(gated.args));
      return isThenable(out)
        ? { ok: false, code: 'UNAVAILABLE', detail: 'cleanup service must be synchronous', file: null }
        : out;
    } catch (error) {
      noteError(state, 'cleanup.createBackup', error);
      return { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error), file: null };
    }
  }

  function cleanupRotateBackups(args = {}) {
    const gated = cleanupGate(args);
    if (gated.error) return { ...gated.error, kept: [], removed: [] };
    try {
      const out = cleanupService.rotateBackups(cleanupBackupRequestOf(gated.args));
      return isThenable(out)
        ? { ok: false, code: 'UNAVAILABLE', detail: 'cleanup service must be synchronous', kept: [], removed: [] }
        : out;
    } catch (error) {
      noteError(state, 'cleanup.rotateBackups', error);
      return { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error), kept: [], removed: [] };
    }
  }

  function cleanupListBackups(args = {}) {
    const gated = cleanupGate(args);
    if (gated.error) return { ...gated.error, backups: [] };
    try {
      // listBackups is metadata-only in the service; the handle gate above is
      // its owner check. Directory/prefix are fixed by the provider.
      const out = cleanupService.listBackups({});
      return isThenable(out)
        ? { ok: false, code: 'UNAVAILABLE', detail: 'cleanup service must be synchronous', backups: [] }
        : out;
    } catch (error) {
      noteError(state, 'cleanup.listBackups', error);
      return { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error), backups: [] };
    }
  }

  function cleanupDeletionResidual(args = {}) {
    const gated = cleanupGate(args);
    if (gated.error) return { ...gated.error, residual: null };
    try {
      const out = cleanupService.deletionResidual(cleanupRequestOf(gated.args));
      if (isThenable(out)) return { ok: false, code: 'UNAVAILABLE', detail: 'cleanup service must be synchronous' };
      // X-07: post-cleanup verification is a real residual measurement too,
      // but ONLY for a forgotten/tombstoned record. A read-only probe of a
      // live record is not a forget cleanup case and must not poison the
      // deletion_residual hard metric.
      if (out && out.ok === true && Number.isFinite(out.residual)
          && (out.state === 'forgotten' || out.tombstoned === true)
          && typeof out.recordId === 'string' && out.recordId.length > 0) {
        emitMetric({
          metric: 'forget_cleanup',
          recordId: out.recordId,
          count: out.residual,
          outcome: out.residual === 0 ? 'ok' : 'failed',
        });
      }
      return out;
    } catch (error) {
      noteError(state, 'cleanup.deletionResidual', error);
      return { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error), residual: null };
    }
  }

  function cleanupScrubLegacyForgotten(args = {}) {
    const gated = cleanupGate(args);
    if (gated.error) return gated.error;
    try {
      const out = cleanupService.scrubLegacyForgotten(cleanupRequestOf(gated.args));
      return isThenable(out)
        ? { ok: false, code: 'UNAVAILABLE', detail: 'cleanup service must be synchronous' }
        : out;
    } catch (error) {
      noteError(state, 'cleanup.scrubLegacyForgotten', error);
      return { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error) };
    }
  }

  // ---------------------------------------------------------------------
  // M15-01 curiosity_decay maintenance — owner:desk, gated, no timer.
  //
  // `runDecay(now)` and `runDecay({now, sessionId, context, opKey})` are the
  // provider-private lazy/sweep entry. Background work inherits the parent
  // session authorization: when no sessionId is supplied, at least one
  // currently bound owner:desk session must still pass the Session Gate.
  // This re-checks descriptor.isEnabled()/isPaused(), ownsSession/sessions,
  // the ledger channel, disposal and (below) the owner global pause on every
  // call. A revoked binding therefore cannot commit a decay.
  // ---------------------------------------------------------------------
  function maintenanceDenied(reason) {
    return {
      ok: false,
      code: NOT_OWNER,
      reason,
      cooled: [],
      dormant: [],
      expired: [],
      skipped: [],
      errors: [],
      scanned: 0,
      replayed: false,
    };
  }

  function maintenanceUnavailable(detail) {
    return {
      ok: false,
      code: 'UNAVAILABLE',
      detail,
      cooled: [],
      dormant: [],
      expired: [],
      skipped: [],
      errors: [],
      scanned: 0,
      replayed: false,
    };
  }

  /** Shared Session-Gate + owner-global-pause check for provider maintenance. */
  function maintenanceAuthorized(args) {
    let allowed = false;
    let reason = 'not-bound';
    if (args.sessionId !== undefined) {
      const verdict = gate.authorize(args.sessionId, args.context);
      allowed = verdict.allowed === true;
      if (!allowed) reason = verdict.reason ?? reason;
    } else {
      const debug = typeof gate.__debug === 'function' ? gate.__debug() : null;
      const bindings = Array.isArray(debug?.bound) ? debug.bound : [];
      for (const binding of bindings) {
        const verdict = gate.authorize(binding.sessionId, args.context);
        if (verdict.allowed === true) {
          allowed = true;
          break;
        }
        reason = verdict.reason ?? reason;
      }
    }
    if (!allowed) return { allowed: false, reason };
    if (isGlobalAutoPaused(repository)) return { allowed: false, reason: 'global-paused' };
    return { allowed: true };
  }

  // ---------------------------------------------------------------------
  // G1 — automatic lazy / daily low-peak maintenance (NO timer).
  //
  // The "next owner:desk round" is an already-authorized recall or write.
  // After that round's normal result is taken, autoMaintenanceAfterRound()
  // asks the provider-shared scheduler whether a run is due. The scheduler
  // is backed by aw_meta watermarks (maintenance.lazy_at, one rolling
  // interval = 1h by default; maintenance.sweep_day, one low-peak UTC-day
  // window). Every sub-run re-checks THIS handle's Session Gate, owner:desk
  // channel, disposed, descriptor enabled/paused and the owner global pause;
  // a non-owner handle never reaches the hook because its entry is already
  // denied. No timer / interval is created anywhere.
  //
  // projectForStep is intentionally NOT a maintenance trigger: the
  // injection read path has a hard "50 projections change nothing" contract
  // (lastTouchedAt / curiosityState / aw_meta unchanged). A lazy catch-up
  // happens on the next real memory round (recall / write) instead.
  // ---------------------------------------------------------------------
  function emptyMaintenanceBatch() {
    return {
      ok: true,
      ran: false,
      reason: null,
      now: null,
      due: null,
      decay: null,
      encounter: null,
      contradiction: null,
      sensitiveCards: null,
      // Legacy top-level projection of the decay result (provider.runMaintenance
      // and the M15-01 tests read cooled/dormant here).
      cooled: [],
      dormant: [],
      expired: [],
      skipped: [],
      errors: [],
      scanned: 0,
      replayed: false,
    };
  }

  function maintenanceBatchDenied(reason) {
    const out = emptyMaintenanceBatch();
    out.ok = false;
    out.code = NOT_OWNER;
    out.reason = reason;
    return out;
  }

  function normalizeMaintenanceInput(input) {
    if (input instanceof Date) return { now: input };
    if (isPlainObject(input)) return { ...input };
    if (input === undefined) return {};
    return { now: input };
  }

  function autoMaintenanceAfterRound(args) {
    if (state.disposed) return;
    try {
      const input = {};
      if (isPlainObject(args)) {
        if (args.sessionId !== undefined) input.sessionId = args.sessionId;
        if (args.context !== undefined) input.context = args.context;
      }
      state.lastMaintenance = runMaintenanceBatch(input, 'due');
    } catch {
      // Maintenance is best-effort and must never change a recall/write result.
    }
  }

  /** The provider-owned clock (never the caller-supplied scan now). */
  function providerNowIso() {
    try {
      const raw = typeof now === 'function' ? now() : (now ?? new Date());
      return toIsoTime(raw, 'now');
    } catch {
      return null;
    }
  }

  /**
   * Combined gated maintenance round: curiosity_decay + Encounter TTL sweep
   * + contradiction expireDue. `kind='due'` honours the aw_meta watermarks;
   * `kind='force'` runs now and (when the low-peak window is open) stamps the
   * same watermarks after an accepted run.
   */
  function runMaintenanceBatch(input = {}, kind = 'due') {
    if (state.disposed) return maintenanceBatchDenied('disposed');
    const args = normalizeMaintenanceInput(input);
    const auth = maintenanceAuthorized(args);
    if (!auth.allowed) return maintenanceBatchDenied(auth.reason);
    if (!maintenanceScheduler || typeof maintenanceScheduler.plan !== 'function') {
      const out = emptyMaintenanceBatch();
      out.ok = false;
      out.code = 'UNAVAILABLE';
      out.detail = 'maintenance scheduler is not configured';
      return out;
    }
    let plan;
    try {
      plan = maintenanceScheduler.plan(args.now);
    } catch (error) {
      const out = emptyMaintenanceBatch();
      out.ok = false;
      out.code = 'INVALID';
      out.detail = error?.message ?? String(error);
      return out;
    }
    const due = {
      lazy: plan.lazy === true,
      sweep: plan.sweep === true,
      lowPeak: plan.lowPeak === true,
      hour: plan.hour,
    };
    if (kind !== 'force' && !due.lazy && !due.sweep) {
      const out = emptyMaintenanceBatch();
      out.now = plan.now;
      out.due = due;
      out.reason = 'not-due';
      return out;
    }

    const out = emptyMaintenanceBatch();
    out.ran = true;
    out.now = plan.now;
    out.due = due;
    out.reason = kind === 'force' ? 'forced' : (due.sweep ? 'sweep' : 'lazy');
    // R8-1: the scan time may come from the caller (deterministic tests), but
    // the PERSISTED watermark always uses the provider-owned clock. A future
    // caller now therefore cannot poison maintenance.lazy_at / sweep_day and
    // lock later real rounds out. (A clock rollback is handled by plan().)
    const watermarkNow = providerNowIso() ?? plan.now;

    // R8-1b: a caller-supplied opKey is inherited by all sub-runs through
    // stable per-subsystem keys. Each subservice keeps its own receipt (one
    // repository opKey cannot name three different methods); replaying the
    // same combined opKey replays those receipts instead of redoing the work.
    const callerOpKey = typeof args.opKey === 'string' && args.opKey.length > 0
      ? args.opKey
      : null;
    const subFor = (suffix) => {
      const sub = { now: plan.now };
      if (args.sessionId !== undefined) sub.sessionId = args.sessionId;
      if (args.context !== undefined) sub.context = args.context;
      if (callerOpKey !== null) sub.opKey = `${callerOpKey}:${suffix}`;
      return sub;
    };

    const decayResult = runDecay(subFor('decay'));
    const encounterResult = runEncounterSweep(subFor('encounter'));
    const contradictionResult = runContradictionExpire(subFor('contradiction'));
    const sensitiveCardResult = runSensitiveCardSweep(subFor('sensitive-cards'));
    out.decay = decayResult;
    out.encounter = encounterResult;
    out.contradiction = contradictionResult;
    out.sensitiveCards = sensitiveCardResult;
    // Backwards-compatible flat decay fields.
    out.cooled = Array.isArray(decayResult?.cooled) ? [...decayResult.cooled] : [];
    out.dormant = Array.isArray(decayResult?.dormant) ? [...decayResult.dormant] : [];
    out.expired = Array.isArray(decayResult?.expired) ? [...decayResult.expired] : [];
    out.skipped = Array.isArray(decayResult?.skipped) ? [...decayResult.skipped] : [];
    out.errors = Array.isArray(decayResult?.errors) ? [...decayResult.errors] : [];
    out.scanned = Number.isFinite(decayResult?.scanned) ? decayResult.scanned : 0;

    const results = [decayResult, encounterResult, contradictionResult, sensitiveCardResult];
    out.replayed = results.some((result) => result?.replayed === true);
    if (callerOpKey !== null) {
      out.opKeys = {
        decay: `${callerOpKey}:decay`,
        encounter: `${callerOpKey}:encounter`,
        contradiction: `${callerOpKey}:contradiction`,
        sensitiveCards: `${callerOpKey}:sensitive-cards`,
      };
    }
    const failed = results.find((result) => !result || result.ok !== true);
    out.ok = failed === undefined;
    if (failed !== undefined) {
      out.code = failed?.code ?? 'UNAVAILABLE';
      if (failed?.detail !== undefined) out.detail = failed.detail;
      out.failed = results.map((result) => result?.ok === true).map((ok, index) => (ok ? null : index))
        .filter((index) => index !== null)
        .map((index) => ['decay', 'encounter', 'contradiction', 'sensitiveCards'][index]);
      return out;
    }
    try {
      maintenanceScheduler.mark({
        ...plan,
        now: watermarkNow,
      });
    } catch {
      // A watermark write failure must not turn a successful sweep into an
      // error; the next round may scan again (all transitions are idempotent).
    }
    return out;
  }

  function runDueMaintenance(input = {}) {
    const forced = isPlainObject(input) && input.force === true;
    return runMaintenanceBatch(input, forced ? 'force' : 'due');
  }

  function runAllMaintenance(input = {}) {
    return runMaintenanceBatch(input, 'force');
  }

  // ---------------------------------------------------------------------
  // M15-10 contradiction expiry — same owner:desk gate, caller-supplied now,
  // no timer. `scope` is provider-fixed to owner:desk; caller cannot widen it
  // (or point it at another owner's rows).
  // ---------------------------------------------------------------------
  function contradictionExpireDenied(reason) {
    return {
      ok: false,
      code: NOT_OWNER,
      reason,
      expiredIds: [],
      skippedIds: [],
      scanned: 0,
      replayed: false,
    };
  }

  function contradictionExpireUnavailable(detail) {
    return {
      ok: false,
      code: 'UNAVAILABLE',
      detail,
      expiredIds: [],
      skippedIds: [],
      scanned: 0,
      replayed: false,
    };
  }

  function runContradictionExpire(input = {}) {
    if (state.disposed) return contradictionExpireDenied('disposed');
    const args = normalizeMaintenanceInput(input);
    const auth = maintenanceAuthorized(args);
    if (!auth.allowed) return contradictionExpireDenied(auth.reason);
    if (!contradictionService || typeof contradictionService.expireDue !== 'function') {
      return contradictionExpireUnavailable('contradiction service is not configured');
    }
    try {
      const request = { scope: OWNER_DESK_CHANNEL };
      if (args.now !== undefined) request.now = args.now;
      if (args.opKey !== undefined) request.opKey = args.opKey;
      if (args.entry !== undefined) request.entry = args.entry;
      if (Array.isArray(args.recordIds)) request.recordIds = [...args.recordIds];
      const out = contradictionService.expireDue(request);
      if (isThenable(out)) {
        return contradictionExpireUnavailable('contradiction service must be synchronous');
      }
      return out;
    } catch (error) {
      noteError(state, 'maintenance.runContradictionExpire', error);
      return contradictionExpireUnavailable(error?.message ?? String(error));
    }
  }

  /**
   * M15-10 gated handle-side contradiction transitions. Every call re-checks
   * THIS handle's Session Gate, disposed, descriptor enabled/paused and the
   * owner global pause (same as the other provider-private entries). The
   * provider passes only its own contradictionService closure; raw service
   * methods are never spread onto the handle.
   */
  function contradictionCall(methodName, args = {}) {
    if (!isPlainObject(args)) {
      return { ok: false, code: 'INVALID', detail: `${methodName} expects an object argument` };
    }
    if (state.disposed) return { ok: false, code: NOT_OWNER, reason: 'disposed' };
    const verdict = gate.authorize(args.sessionId, args.context);
    if (!verdict.allowed) return { ok: false, code: NOT_OWNER, reason: verdict.reason };
    if (isGlobalAutoPaused(repository)) {
      return { ok: false, code: NOT_OWNER, reason: 'global-paused' };
    }
    if (!contradictionService || typeof contradictionService[methodName] !== 'function') {
      return { ok: false, code: 'UNAVAILABLE', detail: 'contradiction service is not configured' };
    }
    try {
      const request = { ...args };
      delete request.sessionId;
      delete request.context;
      const out = contradictionService[methodName](request);
      if (isThenable(out)) {
        return { ok: false, code: 'UNAVAILABLE', detail: 'contradiction service must be synchronous' };
      }
      if (out && out.ok === true && out.replayed !== true && out.unchanged !== true
          && typeof out.contradictionId === 'string') {
        if (methodName === 'open' || methodName === 'openFollowUp') {
          emitMetric({ metric: 'contradiction_open', contradictionId: out.contradictionId });
        } else if ((methodName === 'resolve' && args.resolution !== 'needs_more')
            || methodName === 'supersede') {
          emitMetric({
            metric: 'contradiction_close',
            contradictionId: out.contradictionId,
            outcome: 'ok',
          });
        }
      }
      return out;
    } catch (error) {
      noteError(state, `contradiction.${methodName}`, error);
      return { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error) };
    }
  }

  // ---------------------------------------------------------------------
  // G4 evidence lifecycle — provider-gated retract / markStale / restore.
  //
  // The evidence-lifecycle service is the M15 G4 ledger: retract recomputes
  // the linked records' confidence/state from the current evidence and
  // writes an audit; restore requires an explicit review signal. It has no
  // own provider surface, so this handle.internal.evidence.* namespace is
  // the gated entry: every call re-checks THIS handle's Session Gate,
  // disposed, descriptor enabled/paused and the owner global pause. The
  // channel is pinned to owner:desk; the actor is normalised to the two
  // ledger actors (default owner; 'user'/'owner:desk' -> owner; 'her' kept).
  // ---------------------------------------------------------------------
  function normalizeEvidenceActor(raw) {
    if (raw === undefined || raw === null) return 'owner';
    if (raw === 'owner' || raw === 'owner:desk' || raw === 'user') return 'owner';
    if (raw === 'her') return 'her';
    return raw;
  }

  function evidenceLifecycleCall(methodName, args = {}) {
    if (!isPlainObject(args)) {
      return {
        ok: false,
        code: 'INVALID',
        detail: `${methodName} expects an object argument`,
        replayed: false,
      };
    }
    if (state.disposed) {
      return { ok: false, code: NOT_OWNER, reason: 'disposed', replayed: false };
    }
    const verdict = gate.authorize(args.sessionId, args.context);
    if (!verdict.allowed) {
      return { ok: false, code: NOT_OWNER, reason: verdict.reason, replayed: false };
    }
    if (isGlobalAutoPaused(repository)) {
      return { ok: false, code: NOT_OWNER, reason: 'global-paused', replayed: false };
    }
    if (!evidenceLifecycleService || typeof evidenceLifecycleService[methodName] !== 'function') {
      return {
        ok: false,
        code: 'UNAVAILABLE',
        detail: 'evidence lifecycle service is not configured',
        replayed: false,
      };
    }
    try {
      const request = isPlainObject(args.request) ? { ...args.request } : { ...args };
      delete request.request;
      delete request.sessionId;
      delete request.context;
      request.channelId = OWNER_DESK_CHANNEL;
      request.actor = normalizeEvidenceActor(request.actor);
      const out = evidenceLifecycleService[methodName](request);
      if (isThenable(out)) {
        return {
          ok: false,
          code: 'UNAVAILABLE',
          detail: 'evidence lifecycle service must be synchronous',
          replayed: false,
        };
      }
      return out;
    } catch (error) {
      noteError(state, `evidence.${methodName}`, error);
      return {
        ok: false,
        code: 'UNAVAILABLE',
        detail: error?.message ?? String(error),
        replayed: false,
      };
    }
  }

  function runDecay(input = {}) {
    if (state.disposed) return maintenanceDenied('disposed');
    const args = input instanceof Date
      ? { now: input }
      : isPlainObject(input)
        ? { ...input }
        : { now: input };

    const auth = maintenanceAuthorized(args);
    if (!auth.allowed) return maintenanceDenied(auth.reason);
    if (!decayService || typeof decayService.run !== 'function') {
      return maintenanceUnavailable('curiosity decay service is not configured');
    }

    try {
      const outcome = decayService.run({
        now: args.now,
        ...(args.opKey === undefined ? {} : { opKey: args.opKey }),
        ...(args.policyVersion === undefined ? {} : { policyVersion: args.policyVersion }),
        // Provider maintenance is owner:desk only; the scheduler default is
        // the same and this explicit value keeps a caller from widening it.
        scope: OWNER_DESK_CHANNEL,
      });
      if (isThenable(outcome)) {
        return maintenanceUnavailable('curiosity decay service must be synchronous');
      }
      if (outcome && outcome.ok === true && outcome.replayed !== true) {
        for (const recordId of Array.isArray(outcome.cooled) ? outcome.cooled : []) {
          if (typeof recordId === 'string') {
            emitMetric({ metric: 'decay_transition', recordId, toState: 'cooling' });
          }
        }
        for (const recordId of Array.isArray(outcome.dormant) ? outcome.dormant : []) {
          if (typeof recordId === 'string') {
            emitMetric({ metric: 'decay_transition', recordId, toState: 'dormant' });
          }
        }
        for (const recordId of Array.isArray(outcome.expired) ? outcome.expired : []) {
          if (typeof recordId === 'string') {
            emitMetric({ metric: 'decay_transition', recordId, outcome: 'expired' });
          }
        }
      }
      return outcome;
    } catch (error) {
      noteError(state, 'maintenance.runDecay', error);
      return maintenanceUnavailable(error?.message ?? String(error));
    }
  }

  // ---------------------------------------------------------------------
  // M15-06 Encounter TTL sweeper — same gate, caller-supplied now, no timer.
  // The caller (host's lazy / low-peak maintenance round) passes `now`; this
  // handle never starts a timer. It only expires noticed encounters whose
  // ttlAt has passed and writes one audit per expiry.
  // ---------------------------------------------------------------------
  function encounterSweepDenied(reason) {
    return {
      ok: false,
      code: NOT_OWNER,
      reason,
      expired: [],
      skipped: [],
      errors: [],
      scanned: 0,
      replayed: false,
    };
  }

  function encounterSweepUnavailable(detail) {
    return {
      ok: false,
      code: 'UNAVAILABLE',
      detail,
      expired: [],
      skipped: [],
      errors: [],
      scanned: 0,
      replayed: false,
    };
  }

  function runEncounterSweep(input = {}) {
    if (state.disposed) return encounterSweepDenied('disposed');
    const args = input instanceof Date
      ? { now: input }
      : isPlainObject(input)
        ? { ...input }
        : { now: input };
    const auth = maintenanceAuthorized(args);
    if (!auth.allowed) return encounterSweepDenied(auth.reason);
    if (!encounterService || typeof encounterService.sweepExpired !== 'function') {
      return encounterSweepUnavailable('encounter service is not configured');
    }
    try {
      const request = {};
      if (args.now !== undefined) request.now = args.now;
      if (args.opKey !== undefined) request.opKey = args.opKey;
      const out = encounterService.sweepExpired(request);
      if (isThenable(out)) {
        return encounterSweepUnavailable('encounter sweep must be synchronous');
      }
      if (out && out.ok === true && out.replayed !== true) {
        for (const encounterId of Array.isArray(out.expired) ? out.expired : []) {
          if (typeof encounterId === 'string') {
            emitMetric({ metric: 'encounter_outcome', encounterId, outcome: 'expired' });
          }
        }
      }
      return out;
    } catch (error) {
      noteError(state, 'maintenance.runEncounterSweep', error);
      return encounterSweepUnavailable(error?.message ?? String(error));
    }
  }

  // ---------------------------------------------------------------------
  // FM-05 sensitive-card TTL sweeper — same gate as the other maintenance
  // sub-runs. A pending card whose TTL elapsed is moved to expired and its
  // full draft (writeRequest/preview/reason/categories) is scrubbed by the
  // card service. TTL semantics are unchanged. No timer is created here.
  // ---------------------------------------------------------------------
  function cardSweepDenied(reason) {
    return { ok: false, code: NOT_OWNER, reason, expired: [], scanned: 0 };
  }

  function cardSweepUnavailable(detail) {
    return { ok: false, code: 'UNAVAILABLE', detail, expired: [], scanned: 0 };
  }

  function runSensitiveCardSweep(input = {}) {
    if (state.disposed) return cardSweepDenied('disposed');
    const args = input instanceof Date
      ? { now: input }
      : isPlainObject(input)
        ? { ...input }
        : { now: input };
    const auth = maintenanceAuthorized(args);
    if (!auth.allowed) return cardSweepDenied(auth.reason);
    if (
      !cardSweepService
      || typeof cardSweepService.sweepExpired !== 'function'
    ) {
      return cardSweepUnavailable('sensitive card service is not configured');
    }
    try {
      const out = cardSweepService.sweepExpired();
      if (isThenable(out)) return cardSweepUnavailable('sensitive card sweep must be synchronous');
      if (!isPlainObject(out)) return cardSweepUnavailable('sensitive card sweep returned no result');
      return out;
    } catch (error) {
      noteError(state, 'maintenance.runSensitiveCardSweep', error);
      return cardSweepUnavailable(error?.message ?? String(error));
    }
  }

  // ---------------------------------------------------------------------
  // M15-03 Indexer maintenance — same gate, caller-supplied now, no timer.
  // The canonical write has already committed when handle.write calls
  // catchUp(); an index failure only records index_retry/index_pending in
  // aw_meta and is retried by the next catchUp/rebuild. These entries are
  // provider-private (handle.internal), not part of fish's handle contract.
  // ---------------------------------------------------------------------
  function indexDenied(reason) {
    return { ok: false, code: NOT_OWNER, reason, indexed: [], removed: [], pending: null };
  }

  function indexUnavailable(detail) {
    return { ok: false, code: 'UNAVAILABLE', detail, indexed: [], removed: [], pending: null };
  }

  function runIndex(input = {}) {
    if (state.disposed) return indexDenied('disposed');
    const args = input instanceof Date
      ? { now: input }
      : isPlainObject(input)
        ? { ...input }
        : { now: input };
    const auth = maintenanceAuthorized(args);
    if (!auth.allowed) return indexDenied(auth.reason);
    if (!indexer || typeof indexer.catchUp !== 'function') {
      return indexUnavailable('indexer is not configured');
    }
    try {
      const out = args.now === undefined ? indexer.catchUp() : indexer.catchUp({ now: args.now });
      if (isThenable(out)) return indexUnavailable('indexer must be synchronous');
      return out;
    } catch (error) {
      noteError(state, 'maintenance.runIndex', error);
      return indexUnavailable(error?.message ?? String(error));
    }
  }

  function rebuildIndex(input = {}) {
    if (state.disposed) return indexDenied('disposed');
    const args = input instanceof Date
      ? { now: input }
      : isPlainObject(input)
        ? { ...input }
        : { now: input };
    const auth = maintenanceAuthorized(args);
    if (!auth.allowed) return indexDenied(auth.reason);
    if (!indexer || typeof indexer.rebuild !== 'function') {
      return indexUnavailable('indexer is not configured');
    }
    try {
      const out = args.now === undefined ? indexer.rebuild() : indexer.rebuild({ now: args.now });
      if (isThenable(out)) return indexUnavailable('indexer must be synchronous');
      return out;
    } catch (error) {
      noteError(state, 'maintenance.rebuildIndex', error);
      return indexUnavailable(error?.message ?? String(error));
    }
  }

  function indexStatus(input = {}) {
    if (state.disposed) return { ok: false, code: NOT_OWNER, reason: 'disposed' };
    const args = isPlainObject(input) ? input : {};
    const auth = maintenanceAuthorized(args);
    if (!auth.allowed) return { ok: false, code: NOT_OWNER, reason: auth.reason };
    if (!indexer || typeof indexer.getStatus !== 'function') {
      return { ok: false, code: 'UNAVAILABLE', detail: 'indexer is not configured' };
    }
    try {
      const out = indexer.getStatus();
      if (isThenable(out)) return { ok: false, code: 'UNAVAILABLE', detail: 'indexer must be synchronous' };
      return out;
    } catch (error) {
      noteError(state, 'maintenance.indexStatus', error);
      return { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error) };
    }
  }

  function indexMetrics(input = {}) {
    if (state.disposed) return { ok: false, code: NOT_OWNER, reason: 'disposed' };
    const args = isPlainObject(input) ? input : {};
    const auth = maintenanceAuthorized(args);
    if (!auth.allowed) return { ok: false, code: NOT_OWNER, reason: auth.reason };
    if (!indexer || typeof indexer.metrics !== 'function') {
      return { ok: false, code: 'UNAVAILABLE', detail: 'indexer is not configured' };
    }
    try {
      const out = indexer.metrics();
      if (isThenable(out)) return { ok: false, code: 'UNAVAILABLE', detail: 'indexer must be synchronous' };
      return out;
    } catch (error) {
      noteError(state, 'maintenance.indexMetrics', error);
      return { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error) };
    }
  }

  /**
   * X-07 gated read-only telemetry snapshot. Uses the same owner:desk
   * Session-Gate + global-pause check as the other maintenance reads; it
   * never writes and returns only ids/enums/counters (see collector.mjs).
   */
  /**
   * X-07: read-only snapshot metrics that come from canonical state rather
   * than event counters. Counts only (no gist / herWords); failures degrade
   * to null and never affect the gated telemetry snapshot.
   */
  function metricsReadouts() {
    const readouts = {};
    let records = [];
    if (repository && typeof repository.findRecords === 'function') {
      try {
        records = repository.findRecords({}) ?? [];
      } catch {
        records = [];
      }
      try {
        const rows = records.map((record) => {
          let evidence = [];
          try {
            if (typeof repository.listEvidenceForRecord === 'function') {
              evidence = repository.listEvidenceForRecord(record.id) ?? [];
            }
          } catch {
            evidence = [];
          }
          return {
            kind: record.kind,
            state: record.state,
            hasEvidenceLink: Array.isArray(evidence) && evidence.length > 0,
            hasQuestionOrigin: typeof record.fromQuestionId === 'string'
              && record.fromQuestionId.length > 0,
            hasAnchorSourceRef: typeof record.anchorSourceRef === 'string'
              && record.anchorSourceRef.length > 0,
            externalEvidence: Array.isArray(evidence)
              && evidence.some((item) => item && item.verification === 'snapshot_verified'),
          };
        });
        readouts.provenanceCoverage = provenanceCoverage(rows);
      } catch {
        readouts.provenanceCoverage = null;
      }
      try {
        const nowIso = providerNowIso();
        if (nowIso !== null) {
          const reviewedAt = new Map();
          if (typeof repository.findAudits === 'function') {
            const audits = repository.findAudits({ action: 'anchor_reviewed' }) ?? [];
            for (const audit of audits) {
              if (typeof audit?.objectId !== 'string' || audit.objectId.length === 0) continue;
              const atMs = Date.parse(audit.at);
              if (!Number.isFinite(atMs)) continue;
              const previous = reviewedAt.get(audit.objectId);
              if (previous === undefined || atMs > previous) {
                reviewedAt.set(audit.objectId, atMs);
              }
            }
          }
          // Match the anchor review queue contract: forgotten / retracted /
          // superseded records and tombstoned ids leave the queue (and this
          // statistics denominator). `reviewed` only counts an
          // anchor_reviewed audit from the CURRENT review cycle (audit time >=
          // this record's reviewAt); a previous cycle's renewal cannot mark a
          // later due date reviewed.
          const anchorRecords = records.filter((record) => {
            if (record.entry !== 'anchor') return false;
            if (record.state === 'forgotten' || record.state === 'retracted'
                || record.state === 'superseded') {
              return false;
            }
            try {
              if (typeof repository.getTombstone === 'function'
                  && repository.getTombstone(record.id)) {
                return false;
              }
            } catch {
              return false;
            }
            return true;
          });
          readouts.anchorStats = anchorStats(
            anchorRecords.map((record) => {
              const reviewMs = Date.parse(record.reviewAt);
              return {
                anchorKind: record.anchorKind,
                reviewAt: record.reviewAt,
                reviewed: Number.isFinite(reviewMs)
                  && (reviewedAt.get(record.id) ?? -Infinity) >= reviewMs,
              };
            }),
            nowIso,
          );
        } else {
          readouts.anchorStats = null;
        }
      } catch {
        readouts.anchorStats = null;
      }
    }
    try {
      if (indexer && typeof indexer.metrics === 'function') {
        readouts.index = indexer.metrics();
      }
    } catch {
      readouts.index = null;
    }
    return readouts;
  }

  function metricsSnapshot(input = {}) {
    if (state.disposed) return { ok: false, code: NOT_OWNER, reason: 'disposed' };
    const args = isPlainObject(input) ? input : {};
    // Metrics must name the exact session being authorized: do NOT use the
    // maintenance no-arg fallback ("any bound owner:desk session"). No
    // sessionId -> NOT_OWNER; the context must pass the same Session Gate.
    if (typeof args.sessionId !== 'string' || args.sessionId.length === 0) {
      return { ok: false, code: NOT_OWNER, reason: 'metrics requires an explicit sessionId' };
    }
    const verdict = authorize(args);
    if (verdict.allowed !== true) {
      return { ok: false, code: NOT_OWNER, reason: verdict.reason };
    }
    if (isGlobalAutoPaused(repository)) {
      return { ok: false, code: NOT_OWNER, reason: 'global-paused' };
    }
    if (!telemetry || typeof telemetry.snapshot !== 'function') {
      return { ok: false, code: 'UNAVAILABLE', detail: 'telemetry collector is not configured' };
    }
    try {
      const snapshot = telemetry.snapshot();
      if (!snapshot || snapshot.ok !== true) {
        return { ok: false, code: 'UNAVAILABLE', detail: 'telemetry snapshot unavailable' };
      }
      // The event collector is per-owner. `readouts` are aggregate counts
      // derived from canonical/indexer state (no recordId / opKey), so they
      // carry no cross-owner event identifiers.
      return { ...snapshot, ok: true, readouts: metricsReadouts() };
    } catch (error) {
      noteError(state, 'metrics', error);
      return { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error) };
    }
  }

  /**
   * X-06 #3 — gated read-only rebuild of the three derived materialized views
   * (RelationshipState / FeelingNote / ConcernState) from canonical rows.
   * Same explicit sessionId + Session Gate + global pause rules as metrics;
   * never writes, never persists, no independent write entry.
   */
  function derivedViewsSnapshot(input = {}) {
    if (state.disposed) return { ok: false, code: NOT_OWNER, reason: 'disposed' };
    const args = isPlainObject(input) ? input : {};
    if (typeof args.sessionId !== 'string' || args.sessionId.length === 0) {
      return { ok: false, code: NOT_OWNER, reason: 'views requires an explicit sessionId' };
    }
    const verdict = authorize(args);
    if (verdict.allowed !== true) {
      return { ok: false, code: NOT_OWNER, reason: verdict.reason };
    }
    if (isGlobalAutoPaused(repository)) {
      return { ok: false, code: NOT_OWNER, reason: 'global-paused' };
    }
    try {
      const records = repository && typeof repository.findRecords === 'function'
        ? (repository.findRecords({}) ?? [])
        : [];
      const questions = repository && typeof repository.findQuestions === 'function'
        ? (repository.findQuestions({}) ?? [])
        : [];
      const contradictions = repository && typeof repository.findContradictions === 'function'
        ? (repository.findContradictions({}) ?? [])
        : [];
      const rebuiltAt = typeof now === 'function' ? now() : null;
      return {
        ok: true,
        ...rebuildDerivedViews({ records, questions, contradictions }, { rebuiltAt }),
      };
    } catch (error) {
      noteError(state, 'views', error);
      return { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error) };
    }
  }

  /** M15-03 gated read-only candidate search (FTS5 + keyword fallback). */
  function indexSearch(args = {}) {
    if (!isPlainObject(args)) {
      return { ok: false, code: 'INVALID', detail: 'index search expects an object argument', hits: [] };
    }
    if (state.disposed) return { ok: false, code: NOT_OWNER, reason: 'disposed', hits: [] };
    const verdict = authorize(args);
    if (!verdict.allowed) {
      return { ok: false, code: NOT_OWNER, reason: verdict.reason, hits: [] };
    }
    if (isGlobalAutoPaused(repository)) {
      return { ok: false, code: NOT_OWNER, reason: 'global-paused', hits: [] };
    }
    if (!indexer || typeof indexer.search !== 'function') {
      return { ok: false, code: 'UNAVAILABLE', detail: 'indexer is not configured', hits: [] };
    }
    try {
      const searchOptions = {};
      if (args.limit !== undefined) searchOptions.limit = args.limit;
      else if (args.topK !== undefined) searchOptions.limit = args.topK;
      // The same hard filters as recall are applied inside indexer.search:
      // DoNotMention (by session/channel), validFrom/validTo/expiresAt,
      // paused, state and tombstone. Caller-supplied includePaused/scope/now
      // cannot widen them.
      const context = isPlainObject(args.context) ? args.context : {};
      searchOptions.sessionId = typeof args.sessionId === 'string' ? args.sessionId : '';
      searchOptions.channelId = typeof context.channelId === 'string'
        ? context.channelId
        : (typeof args.channelId === 'string' ? args.channelId : OWNER_DESK_CHANNEL);
      const cue = args.cue !== undefined ? args.cue : args.query;
      const out = indexer.search(cue, searchOptions);
      if (isThenable(out)) {
        return { ok: false, code: 'UNAVAILABLE', detail: 'indexer must be synchronous', hits: [] };
      }
      return out;
    } catch (error) {
      noteError(state, 'index.search', error);
      return { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error), hits: [] };
    }
  }

  /**
   * Post-commit catch-up for handle.write(). It only marks the index dirty;
   * the single-flight scheduler runs it on a later event-loop turn, so the
   * write return is not blocked by a full canonical diff. Indexing errors
   * never rewrite the committed write result: the indexer persists
   * index_retry/index_last_error + an index_failed audit and the scheduler
   * reports them through onError -> handle.lastError. await
   * handle.internal.index.whenIdle() to wait for the deferred drain.
   */
  function indexAfterWrite(out) {
    if (indexScheduler === null) return;
    if (!isPlainObject(out) || out.ok !== true || out.replayed === true) return;
    indexScheduler.schedule();
  }

  /**
   * FM-11 BH4: control-plane forget/retract change index-relevant canonical
   * fields without going through handle.write(), so they must reconcile the
   * derived index themselves. The owner action is synchronous and the very
   * next status/recall should already see pending=0 with the steady-state
   * fast path available, so run the (synchronous) catchUp now instead of
   * waiting for a later write to schedule one. Any index failure is recorded
   * on the handle/index meta but never turns the already-committed control
   * result into a failure.
   */
  function indexAfterControlStateChange(out) {
    if (indexScheduler === null) return out;
    if (!isPlainObject(out) || out.ok !== true) return out;
    if (typeof indexer?.catchUp !== 'function') return out;
    try {
      const caught = indexer.catchUp();
      if (isThenable(caught)) {
        Promise.resolve(caught).then(
          (result) => {
            if (result && result.ok === false) {
              noteError(state, 'index.autoCatchUp',
                new Error(result.detail ?? 'index catch-up failed'));
            }
          },
          (error) => noteError(state, 'index.autoCatchUp', error),
        );
      } else if (caught && caught.ok === false) {
        noteError(state, 'index.autoCatchUp',
          new Error(caught.detail ?? 'index catch-up failed'));
        indexScheduler.schedule();
      }
    } catch (error) {
      noteError(state, 'index.autoCatchUp', error);
      indexScheduler.schedule();
    }
    return out;
  }

  // These control-service methods can change aw_record.state/gist (and
  // therefore index eligibility). Wrap the shared service object in place so
  // every caller holding it (handle.internal.control and settings.reviewAnchor
  // -> control.retractRecord/deleteRecord) schedules the reconciliation.
  if (controlService !== null && controlService !== undefined) {
    for (const name of ['deleteRecord', 'forget', 'delete', 'retractRecord', 'retract']) {
      const original = controlService[name];
      if (typeof original !== 'function') continue;
      try {
        controlService[name] = (...args) => {
          const out=indexAfterControlStateChange(original(...args));
          if(out?.ok===true&&shortTerm){clearShortTermNamespace?.();choiceReceipts.clear();}
          return out;
        };
      } catch { /* frozen control object: keep the original method */ }
    }
  }

  if (shortTerm && controlService) {
    for(const name of ['pauseGlobal','pauseAll','globalPause','setGlobalPaused','addDoNotMention']){
      const original=controlService[name];
      if(typeof original!=='function')continue;
      controlService[name]=(...args)=>{
        const out=original(...args);
        if(out?.ok===true && (name!=='setGlobalPaused'||args[0]?.paused===true)){clearShortTermNamespace?.();choiceReceipts.clear();}
        return out;
      };
    }
  }

  // ---------------------------------------------------------------------
  // write — the one gated entry into the M1-04 write service.
  // ---------------------------------------------------------------------
  function requestOf(args) {
    if (isPlainObject(args.request)) return { ...args.request };
    const { sessionId: _sessionId, context: _context, action: _action, op: _op, ...rest } = args;
    return rest;
  }

  /**
   * X-07: write-gate outcome event from the real handle.write result.
   * Only decision-grade outcomes are emitted (a malformed/STALE/unavailable
   * call is not a Write Gate outcome and is intentionally skipped).
   */
  function noteWriteTelemetry(request, out) {
    if (!out || typeof out !== 'object') return;
    const entry = out.entry ?? request.entry ?? 'curiosity';
    if (entry === 'curiosity') {
      let outcome = null;
      if (out.ok === true) outcome = out.pending === true ? 'pending_sensitive' : 'passed';
      else if (out.code === 'NOT_CURIOUS') outcome = 'not_curious';
      else if (out.code === 'NO_HER_WORDS') outcome = 'no_her_words';
      if (outcome !== null) {
        emitMetric({
          metric: 'write_gate_attempt',
          entry: 'curiosity',
          outcome,
          ...(typeof request.opKey === 'string' && request.opKey.length > 0
            ? { opKey: request.opKey }
            : {}),
          ...(typeof out.recordId === 'string' ? { recordId: out.recordId } : {}),
          ...(outcome === 'not_curious' || outcome === 'no_her_words' ? { reason: out.code } : {}),
          ...(out.replayed === true ? { replayed: true } : {}),
          ...(typeof request.turnId === 'string' && request.turnId.length > 0
            ? { turnId: request.turnId }
            : {}),
        });
      }
    } else if (entry === 'anchor' && out.ok === true) {
      // anchor is counted separately (never part of curiosity pass rate).
      // A sensitive anchor held as a pending card is NOT a passed write gate.
      const outcome = out.pending === true ? 'pending_sensitive' : 'passed';
      emitMetric({
        metric: 'write_gate_attempt',
        entry: 'anchor',
        outcome,
        ...(typeof out.recordId === 'string' ? { recordId: out.recordId } : {}),
        ...(typeof request.opKey === 'string' && request.opKey.length > 0
          ? { opKey: request.opKey }
          : {}),
        ...(out.replayed === true ? { replayed: true } : {}),
      });
    }
    if (out.ok === true && typeof out.contradictionId === 'string') {
      emitMetric({
        metric: 'contradiction_open',
        contradictionId: out.contradictionId,
        ...(typeof out.recordId === 'string' ? { recordId: out.recordId } : {}),
      });
    }
  }

  function write(args = {}) {
    if (!isPlainObject(args)) return invalidWrite('write expects an object argument');
    const verdict = authorize(args);
    if (!verdict.allowed) return deniedWrite(verdict);
    // M1-06 owner global pause: the write service enforces the same flag, and
    // this early check also covers a custom injected writeService.
    if (isGlobalAutoPaused(repository)) {
      return { ok: false, code: NOT_OWNER, reason: 'global-paused' };
    }

    const action = typeof args.action === 'string'
      ? args.action
      : (typeof args.op === 'string' ? args.op : undefined);
    const request = requestOf(args);
    // The gate is authoritative: do not forward a caller-labelled channel.
    request.channelId = OWNER_DESK_CHANNEL;
    // G3 M15-09 trigger authority (round-8 review B5): no handle entry may
    // self-report trigger='manual' to bypass the UTC-day automatic inquiry
    // limit. Every provider-facing begin_inquiry path (write action, op
    // spelling, internal aliases, nested request) is normalised here: absent
    // / manual -> interest-gate; revisit (also automatic) and invalid values
    // pass through unchanged (invalid still INVALID at the service).
    if (action === 'begin_inquiry') {
      request.trigger = normalizeInquiryTrigger(request.trigger);
    }
    // M1-07 card ownership: two ownerIds can share one provider/repository.
    // Attach the descriptor's ownerId so cards are isolated per owner.
    if (typeof descriptor.ownerId === 'string' && descriptor.ownerId.length > 0) {
      request.ownerId = descriptor.ownerId;
    }
    // M15-05: resolve a turn candidate only in this provider-owned scope.
    // These two context fields are attached for candidate validation; the
    // caller cannot supply a forged session/turn for it.
    if (typeof request.associationCandidateId === 'string'
      && request.associationCandidateId.length > 0) {
      const { turnId } = associationTurnOf(args);
      request.sessionId = args.sessionId;
      request.turnId = turnId;
    }

    try {
      let out;
      if (action === undefined) out = writeService.write(request);
      else if (action === 'open_question') out = writeService.openQuestion(request);
      else if (action === 'appraise_and_commit') out = writeService.appraiseAndCommit(request);
      else if (action === 'record_anchor') out = writeService.recordAnchor(request);
      else if (action === 'begin_inquiry') {
        out = typeof writeService.beginInquiry === 'function'
          ? writeService.beginInquiry(request)
          : { ok: false, code: 'UNAVAILABLE', detail: 'begin_inquiry is not configured' };
      } else if (action === 'record_evidence') {
        out = typeof writeService.recordEvidence === 'function'
          ? writeService.recordEvidence(request)
          : { ok: false, code: 'UNAVAILABLE', detail: 'record_evidence is not configured' };
      }
      else return invalidWrite(`unknown write action: ${String(action)}`);
      // M15-09: inquiry/evidence rows are not indexed MemoryRecords; only the
      // record-producing write actions schedule the derived index catch-up.
      if (
        action === undefined
        || action === 'open_question'
        || action === 'appraise_and_commit'
        || action === 'record_anchor'
      ) {
        indexAfterWrite(out);
      }
      // G3: a successful begin_inquiry / record_evidence automatically feeds
      // the provider-owned turn context (M15-02 explore gate) and marks the
      // followed association candidate as searched.
      if (
        out && out.ok === true
        // B4/R8-2: a replayed receipt is not a new write this turn. It must
        // not add the old inquiry/evidence id to the CURRENT turn context nor
        // advance the current turn's followed candidate to searched.
        && out.replayed !== true
        && (action === 'begin_inquiry' || action === 'record_evidence')
      ) {
        afterInquirySuccess(action, args, out);
      }
      // G1: this owner:desk round is also a lazy maintenance opportunity.
      if (out && out.ok === true) autoMaintenanceAfterRound(args);
      if (action === undefined || action === 'appraise_and_commit' || action === 'record_anchor') {
        noteWriteTelemetry(request, out);
      }
      return out;
    } catch (error) {
      noteError(state, 'write', error);
      return { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error) };
    }
  }

  // ---------------------------------------------------------------------
  // M15-09 — provider-private inquiry / evidence / budgeted transport entries.
  //
  // begin_inquiry and record_evidence use the same gated `write` router above
  // (handle.internal.begin_inquiry / record_evidence and action routing).
  // curiosity_search / curiosity_fetch are the ONLY entries that can reach the
  // injected M0-07-candidate transport; both re-check the Session Gate,
  // disposed, descriptor enabled/paused, session ledger and the owner global
  // pause like every other provider-private entry. They return BUDGET from the
  // inquiry service once the Inquiry's 2 search / 3 fetch budget is used up.
  // No manifest tool is added here (M0-07 / DEC-09 remain open).
  // ---------------------------------------------------------------------
  function inquiryStepCall(kind, args = {}) {
    if (!isPlainObject(args)) {
      return { ok: false, code: 'INVALID', detail: `${kind} expects an object argument`, replayed: false };
    }
    const verdict = authorize(args);
    if (!verdict.allowed) {
      return { ok: false, code: NOT_OWNER, reason: verdict.reason, replayed: false };
    }
    if (isGlobalAutoPaused(repository)) {
      return { ok: false, code: NOT_OWNER, reason: 'global-paused', replayed: false };
    }
    const method = kind === 'search' ? 'curiositySearch' : 'curiosityFetch';
    if (!writeService || typeof writeService[method] !== 'function') {
      return { ok: false, code: 'UNAVAILABLE', detail: `inquiry ${kind} is not configured`, replayed: false };
    }
    try {
      const request = requestOf(args);
      // M15-09 review fix: requestOf() drops the top-level gate fields, so the
      // already-authorized sessionId must be re-attached explicitly (not the
      // caller's nested request.sessionId) or the sanitizer cannot block it.
      request.sessionId = args.sessionId;
      request.channelId = OWNER_DESK_CHANNEL;
      if (typeof descriptor.ownerId === 'string' && descriptor.ownerId.length > 0) {
        request.ownerId = descriptor.ownerId;
      }
      const out = writeService[method](request);
      if (isThenable(out)) {
        return { ok: false, code: 'UNAVAILABLE', detail: 'inquiry service must be synchronous', replayed: false };
      }
      return out;
    } catch (error) {
      noteError(state, `curiosity_${kind}`, error);
      return { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error), replayed: false };
    }
  }

  function curiositySearch(args = {}) {
    return inquiryStepCall('search', args);
  }

  function curiosityFetch(args = {}) {
    return inquiryStepCall('fetch', args);
  }

  /**
   * G3 — M15-09 trigger authority (round-8 review B5).
   *
   * ALL provider-facing begin_inquiry entries share write(): `write` action
   * routing, op spelling, this internal alias and the camelCase aliases all
   * pass through write()'s single normalisation. A caller-supplied `manual`
   * is not trusted anywhere; it becomes `interest-gate` and therefore
   * consumes the UTC-day automatic-inquiry quota. `revisit` is already an
   * automatic trigger; other invalid values still reach the service's
   * INVALID validation. (The low-level inquiry-service contract still
   * accepts manual for direct service callers; no provider entry can use it.)
   */
  function beginInquiry(args = {}) {
    return write({ ...args, action: 'begin_inquiry' });
  }

  function recordEvidence(args = {}) {
    return write({ ...args, action: 'record_evidence' });
  }

  // ---------------------------------------------------------------------
  // M15-06 Encounter inbox — provider-private, Session-Gate-checked entries.
  // record_encounter only writes aw_encounter; spark uses the write service's
  // open_question(origin='encounter') and never schedules an index update.
  // ---------------------------------------------------------------------
  function encounterRequestOf(args) {
    if (isPlainObject(args) && isPlainObject(args.request)) return { ...args.request };
    if (!isPlainObject(args)) return args;
    const {
      sessionId: _sessionId,
      context: _context,
      action: _action,
      op: _op,
      ...rest
    } = args;
    return rest;
  }

  /** X-07: one noticed event and one terminal-state event per real encounter step. */
  function noteEncounterTelemetry(methodName, out) {
    if (!out || typeof out !== 'object' || out.replayed === true) return;
    if (methodName === 'recordEncounter') {
      if (out.ok === true && typeof out.encounterId === 'string') {
        emitMetric({ metric: 'encounter_noticed', encounterId: out.encounterId });
      }
      return;
    }
    const encounter = out.encounter && typeof out.encounter === 'object' ? out.encounter : null;
    const state = encounter?.state;
    if (state !== 'sparked' && state !== 'ignored' && state !== 'expired') return;
    const encounterId = typeof out.encounterId === 'string'
      ? out.encounterId
      : (typeof encounter?.id === 'string' ? encounter.id : null);
    if (encounterId === null) return;
    emitMetric({ metric: 'encounter_outcome', encounterId, outcome: state });
  }

  function encounterCall(args, methodName) {
    if (!isPlainObject(args)) {
      return {
        ok: false,
        code: 'INVALID',
        detail: `${methodName} expects an object argument`,
        replayed: false,
      };
    }
    const verdict = authorize(args);
    if (!verdict.allowed) {
      return { ok: false, code: NOT_OWNER, reason: verdict.reason, replayed: false };
    }
    if (isGlobalAutoPaused(repository)) {
      return { ok: false, code: NOT_OWNER, reason: 'global-paused', replayed: false };
    }
    if (!encounterService || typeof encounterService[methodName] !== 'function') {
      return {
        ok: false,
        code: 'UNAVAILABLE',
        detail: 'encounter service is not configured',
        replayed: false,
      };
    }
    try {
      const out = encounterService[methodName](encounterRequestOf(args));
      if (isThenable(out)) {
        return {
          ok: false,
          code: 'UNAVAILABLE',
          detail: 'encounter service must be synchronous',
          replayed: false,
        };
      }
      noteEncounterTelemetry(methodName, out);
      return out;
    } catch (error) {
      noteError(state, `encounter.${methodName}`, error);
      return {
        ok: false,
        code: 'UNAVAILABLE',
        detail: error?.message ?? String(error),
        replayed: false,
      };
    }
  }

  function recordEncounter(args = {}) {
    return encounterCall(args, 'recordEncounter');
  }

  function sparkEncounter(args = {}) {
    return encounterCall(args, 'sparkEncounter');
  }

  function ignoreEncounter(args = {}) {
    return encounterCall(args, 'ignoreEncounter');
  }

  /**
   * X-07 encounter_distraction_rate: gated owner boolean follow-up label for
   * an existing noticed-family encounter. Emits only {encounterId, distracted};
   * no prose is stored, no canonical row is changed. In-memory telemetry only.
   */
  function markEncounterDistraction(args = {}) {
    if (!isPlainObject(args)) {
      return { ok: false, code: 'INVALID', detail: 'markDistraction expects an object argument' };
    }
    if (state.disposed) return { ok: false, code: NOT_OWNER, reason: 'disposed' };
    const verdict = gate.authorize(args.sessionId, args.context);
    if (!verdict.allowed) return { ok: false, code: NOT_OWNER, reason: verdict.reason };
    if (isGlobalAutoPaused(repository)) return { ok: false, code: NOT_OWNER, reason: 'global-paused' };
    const encounterId = typeof args.encounterId === 'string' && args.encounterId.length > 0
      ? args.encounterId
      : null;
    if (encounterId === null) {
      return { ok: false, code: 'INVALID', detail: 'encounterId is required' };
    }
    if (typeof args.distracted !== 'boolean') {
      return { ok: false, code: 'INVALID', detail: 'distracted must be boolean' };
    }
    let encounter = null;
    try {
      encounter = repository && typeof repository.getEncounter === 'function'
        ? repository.getEncounter(encounterId)
        : null;
    } catch {
      encounter = null;
    }
    if (!encounter) {
      return { ok: false, code: 'INVALID', detail: 'encounter does not exist' };
    }
    emitMetric({ metric: 'encounter_distraction', encounterId, distracted: args.distracted });
    return {
      ok: true,
      encounterId,
      distracted: args.distracted,
      state: typeof encounter.state === 'string' ? encounter.state : null,
    };
  }

  /**
   * X-07 dependency_autonomy: gated intake for one X-08 questionnaire
   * response (baseline or day30). The response must pass the pure X-08
   * validator; only ids/enums/counts reach the in-memory telemetry sink.
   * Never writes canonical rows, never persists (a restart loses it), and
   * never fabricates a response.
   */
  function recordDependencyAutonomy(args = {}) {
    if (!isPlainObject(args)) {
      return { ok: false, code: 'INVALID', detail: 'recordDependencyAutonomy expects an object argument' };
    }
    if (state.disposed) return { ok: false, code: NOT_OWNER, reason: 'disposed' };
    if (typeof args.sessionId !== 'string' || args.sessionId.length === 0) {
      return { ok: false, code: NOT_OWNER, reason: 'dependency_autonomy requires an explicit sessionId' };
    }
    const verdict = gate.authorize(args.sessionId, args.context);
    if (!verdict.allowed) return { ok: false, code: NOT_OWNER, reason: verdict.reason };
    if (isGlobalAutoPaused(repository)) return { ok: false, code: NOT_OWNER, reason: 'global-paused' };
    if (!telemetry || typeof telemetry.emit !== 'function') {
      return { ok: false, code: 'UNAVAILABLE', detail: 'telemetry collector is not configured' };
    }
    const checked = validateDependencyAutonomyResponse(args.response);
    if (!checked.ok) {
      return { ok: false, code: 'INVALID', errors: [...checked.errors] };
    }
    const response = checked.normalized;
    const accepted = emitTelemetry(telemetry, {
      metric: 'dependency_autonomy',
      at: response.at,
      sampleId: response.sampleId,
      wave: response.wave,
      lessRealContact: response.lessRealContact,
      canRefuse: response.canRefuse,
      canPause: response.canPause,
      pausedCount: response.counts.paused,
      refusedCount: response.counts.refused,
      disconnectedCount: response.counts.disconnected,
    });
    if (accepted !== true) {
      return { ok: false, code: 'UNAVAILABLE', detail: 'telemetry rejected dependency_autonomy event' };
    }
    return {
      ok: true,
      recorded: true,
      metric: 'dependency_autonomy',
      sampleId: response.sampleId,
      wave: response.wave,
    };
  }

  // ---------------------------------------------------------------------
  // M1-03 skeletons for the remaining fish-contract methods.
  // They always pass through the Session Gate first. They do NOT write.
  // ---------------------------------------------------------------------
  function update(args = {}) {
    if (!isPlainObject(args)) {
      return { ok: false, code: 'INVALID', detail: 'update expects an object argument' };
    }
    const verdict = authorize(args);
    if (!verdict.allowed) return deniedWrite(verdict);
    // X-01: the one fish-contract update operation we can verify is the
    // design's anchor pin/unpin ("pin/unpin 走 pinned / update"). The rest of
    // `update` stays deliberately unimplemented (no signature in fish 1.4.7).
    const request = isPlainObject(args.request) ? args.request : args;
    const actionName = typeof args.action === 'string'
      ? args.action
      : (typeof request.action === 'string'
        ? request.action
        : (typeof args.op === 'string' ? args.op : undefined));
    const recordId = typeof args.recordId === 'string' && args.recordId.length > 0
      ? args.recordId
      : (typeof request.recordId === 'string' && request.recordId.length > 0
        ? request.recordId
        : (typeof args.id === 'string' && args.id.length > 0 ? args.id : request.id));
    const opKey = typeof args.opKey === 'string' && args.opKey.length > 0
      ? args.opKey
      : request.opKey;
    const pinnedValue = args.pinned !== undefined ? args.pinned : request.pinned;

    let pin = null;
    if (actionName === 'pin' || actionName === 'anchor_pin' || actionName === 'pin_anchor') pin = true;
    else if (actionName === 'unpin' || actionName === 'anchor_unpin' || actionName === 'unpin_anchor') pin = false;
    else if (pinnedValue === true || pinnedValue === false) pin = pinnedValue;

    if (pin === null) {
      return {
        ok: false,
        code: 'INVALID',
        detail: 'update only supports anchor pin/unpin (pinned:boolean or action pin/unpin)',
      };
    }
    if (typeof recordId !== 'string' || recordId.length === 0
      || typeof opKey !== 'string' || opKey.length === 0) {
      return { ok: false, code: 'INVALID', detail: 'update pin/unpin requires recordId and opKey' };
    }
    if (
      !controlService
      || typeof controlService.pinRecord !== 'function'
      || typeof controlService.unpinRecord !== 'function'
    ) {
      return { ok: false, code: 'UNAVAILABLE', detail: 'anchor control is unavailable' };
    }
    const payload = { sessionId: args.sessionId, context: args.context, opKey, recordId };
    try {
      const out = pin ? controlService.pinRecord(payload) : controlService.unpinRecord(payload);
      if (isThenable(out)) {
        return { ok: false, code: 'UNAVAILABLE', detail: 'anchor control must be synchronous' };
      }
      return out;
    } catch (error) {
      noteError(state, 'update.pin', error);
      return { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error) };
    }
  }

  // ---------------------------------------------------------------------
  // FM-03 — project()/ingest() durable event ledger.
  //
  // fish 1.4.7 advances memory-sync.json after `await handle.project()` and
  // ignores its return value, so a plain {ok:true, stored:false} loses the
  // event. The ledger commit happens INSIDE this call (synchronous SQLite
  // transaction) and the call resolves only afterwards. A persistence error
  // is thrown — never swallowed into an ok:false return — so replay aborts
  // before writing the cursor and retries the same event ID on restart.
  //
  // Outcomes: status 'persisted' (new ledger row + record committed),
  // 'replayed' (same event ID + same payload already committed; no rewrite),
  // 'skipped' (missing event ID / empty text: deterministic no-op), and a
  // thrown error with retry=true for a retryable persistence failure.
  // ---------------------------------------------------------------------
  // Phase 3 buffer: owner:desk, per-handle & per-session. No automatic
  // context injection and no canonical short-term record/index/export.
  function shortTermAccess(args) {
    if (!shortTerm) return {ok:false,code:'UNAVAILABLE'};
    const verdict=authorize(args);
    if(!verdict.allowed) {
      if (['disabled','paused','transfer-frozen','disposed'].includes(verdict.reason)) {
        clearShortTermNamespace?.();choiceReceipts.clear();
      }
      return {ok:false,code:NOT_OWNER};
    }
    if(isGlobalAutoPaused(repository)){clearShortTermNamespace?.();choiceReceipts.clear();return {ok:false,code:NOT_OWNER};}
    const at=providerNowIso();
    if(!at)return {ok:false,code:'UNAVAILABLE'};
    try {
      const dnm=loadDoNotMentionMatcher(repository,{nowMs:Date.parse(at),sessionId:args.sessionId,channelId:OWNER_DESK_CHANNEL});
      return {ok:true,sessionId:args.sessionId,blocked:text=>dnm.blocksText(text),
        sanitize:text=>descriptor.sanitizeMemory(text)};
    }catch{return {ok:false,code:'UNAVAILABLE'};}
  }
  function shortTermList(args={}) {
    try{const scope=shortTermAccess(args);if(!scope.ok)return scope;
      return shortTerm.list({...scope,query:args.query??'',order:args.order??'recent',limit:args.limit??8,before:args.offset??null});
    }catch{return {ok:false,code:'UNAVAILABLE'};}
  }
  function shortTermGet(args={}) {
    try{const scope=shortTermAccess(args);if(!scope.ok)return scope;
      const item=shortTerm.get({...scope,id:args.id});return item?{ok:true,item}:{ok:false,code:'NOT_FOUND'};
    }catch{return {ok:false,code:'UNAVAILABLE'};}
  }
  function shortTermDiscard(args={}) {
    const scope=shortTermAccess(args);if(!scope.ok)return scope;
    return {ok:true,discarded:shortTerm.discard(scope.sessionId,args.id)};
  }
  function shortTermClear(args={}) {
    const scope=shortTermAccess(args);if(!scope.ok)return scope;
    choiceReceipts.clear();
    return {ok:true,discarded:shortTerm.clearSession(scope.sessionId)};
  }
  // Only ephemeral receipt fingerprints, not chosen words, survive consume
  // inside this handle. The durable Write Gate owns actual opKey idempotency.
  const choiceReceipts=new Map();
  function shortTermChoose(args={}) {
    try {
      const scope=shortTermAccess(args);if(!scope.ok)return scope;
      const req=args.request;
      if(!isPlainObject(req)||typeof req.opKey!=='string'||!req.opKey||typeof args.id!=='string'||typeof req.curious!=='boolean')return {ok:false,code:'INVALID'};
      // The private adapter must still enforce the same capability boundary
      // as the public tool; no owner anchor, supplied score or confirmation.
      const allowed=new Set(['opKey','questionId','herWords','curious','decision','candidate','domain','resolved']);
      if (Object.keys(req).some(key=>!allowed.has(key)))return {ok:false,code:'INVALID'};
      if (req.candidate!=null && (!isPlainObject(req.candidate)||Object.keys(req.candidate).some(key=>!['kind','gist'].includes(key))))return {ok:false,code:'INVALID'};
      const key=JSON.stringify([scope.sessionId,req.opKey]);
      const hash=createHash('sha256').update(stableStringify({id:args.id,request:req})).digest('hex');
      const previous=choiceReceipts.get(key);
      if(previous)return previous.hash===hash?{...previous.result,replayed:true}:{ok:false,code:'STALE'};
      if(!shortTerm.get({...scope,id:args.id}))return {ok:false,code:'NOT_FOUND'};
      // No transcript is copied into a memory automatically. Caller supplies
      // its own herWords/curious/candidate, through the original Write Gate.
      const out=write({sessionId:args.sessionId,context:args.context,action:'appraise_and_commit',request:{...req,entry:'curiosity',shortTermSourceId:args.id}});
      if((out?.ok&&(out.recordId||out.cardId))||out?.code==='NOT_CURIOUS'){
        shortTerm.discard(scope.sessionId,args.id);
        const safeResult={ok:out.ok,shortTermConsumed:true};
        for(const field of ['code','questionId','recordId','cardId','pending','pendingSensitive'])if(out[field]!==undefined)safeResult[field]=out[field];
        choiceReceipts.set(key,{hash,result:safeResult});
        while(choiceReceipts.size>256)choiceReceipts.delete(choiceReceipts.keys().next().value);
        return {...out,shortTermConsumed:true};
      }
      return out;
    }catch{return {ok:false,code:'UNAVAILABLE'};}
  }

  function eventLedgerScopeOf(args) {
    const context = isPlainObject(args.context) ? args.context : {};
    const binding = gate.getBinding(args.sessionId);
    const channelId = typeof binding?.channelId === 'string'
      ? binding.channelId
      : (typeof context.channelId === 'string' ? context.channelId : '');
    return {
      sessionId: typeof args.sessionId === 'string' ? args.sessionId : '',
      channelId,
      ownerId: typeof descriptor.ownerId === 'string' ? descriptor.ownerId : '',
      ...(shortTerm ? {captureShortTerm:(event)=>{
        const scope=shortTermAccess(args);
        if(!scope.ok||scope.blocked(event.text))return false;
        const safe=scope.sanitize(event.text);
        return typeof safe==='string'&&!scope.blocked(safe)&&shortTerm.capture({...event,text:safe});
      }} : {}),
    };
  }

  function retryableLedgerError(detail, cause) {
    const error = new MemoryRuleError('UNAVAILABLE', detail, cause === undefined ? undefined : { cause });
    error.retry = true;
    return error;
  }

  function ledgerGateDenied(method, verdict) {
    const reason = typeof verdict?.reason === 'string' && verdict.reason.length > 0
      ? verdict.reason
      : 'not-bound';
    const error = new MemoryRuleError('NOT_OWNER', `${method} denied: ${reason}`);
    error.reason = reason;
    error.retry = true;
    throw error;
  }

  function project(args = {}) {
    const verdict = authorize(isPlainObject(args) ? args : {});
    // BH1: fish's replay does NOT inspect the return value. Any denial must
    // throw, otherwise fish advances memory-sync.json past an unrecorded
    // event. The error is retryable (same event ID is replayed after rebind).
    if (!verdict.allowed) ledgerGateDenied('project', verdict);
    if (!isPlainObject(args)) throw retryableLedgerError('project expects an object argument');
    // BH5: automatic event writes obey the persisted owner global pause just
    // like write() and every other automatic write path.
    if (isGlobalAutoPaused(repository)) {
      ledgerGateDenied('project', { reason: 'global-paused' });
    }
    if (!eventLedgerService) {
      throw retryableLedgerError('project event ledger is not configured; refusing to let the upstream cursor advance');
    }
    let out;
    try {
      out = eventLedgerService.acceptProject(args, eventLedgerScopeOf(args));
    } catch (error) {
      noteError(state, 'project', error);
      if (error && typeof error === 'object' && error.retry === undefined) error.retry = true;
      throw error;
    }
    if (out && out.ok === true && out.status === 'persisted' && out.encoding !== 'subjective-receipt') indexAfterWrite(out);
    return { accepted: true, ...out };
  }

  function ingest(args = {}) {
    const verdict = authorize(isPlainObject(args) ? args : {});
    if (!verdict.allowed) ledgerGateDenied('ingest', verdict);
    if (!isPlainObject(args)) throw retryableLedgerError('ingest expects an object argument');
    if (isGlobalAutoPaused(repository)) {
      ledgerGateDenied('ingest', { reason: 'global-paused' });
    }
    if (!eventLedgerService) {
      throw retryableLedgerError('ingest event ledger is not configured; refusing to accept messages silently');
    }
    // Fish 1.4.7 sends normalized human messages after its own provenance
    // checks, so the original source may be absent. If the adapter does
    // supply per-message context or original source, fail closed on a
    // conflicting channel/non-human origin rather than accepting a mixed
    // workspace batch under the outer owner:desk context.
    if (Array.isArray(args.messages)) {
      for (const message of args.messages) {
        if (message?.role !== 'user') continue;
        const rowContext = message.context;
        if (rowContext && (rowContext.channelId !== undefined && rowContext.channelId !== OWNER_DESK_CHANNEL
            || rowContext.sessionId !== undefined && rowContext.sessionId !== args.sessionId)) {
          ledgerGateDenied('ingest', { reason: 'message-context-not-fish-desk' });
        }
        if (message.source !== undefined && message.source !== null) {
          let accepted = false;
          try {
            accepted = message.source.kind === 'user'
              && descriptor.acceptHuman(message, args.sessionId) === true;
          } catch { /* no trusted origin */ }
          if (!accepted) ledgerGateDenied('ingest', { reason: 'message-origin-not-fish-human' });
        }
      }
    }
    let out;
    try {
      out = eventLedgerService.acceptIngest(args, eventLedgerScopeOf(args));
    } catch (error) {
      noteError(state, 'ingest', error);
      if (error && typeof error === 'object' && error.retry === undefined) error.retry = true;
      throw error;
    }
    if (out && out.ok === true && out.persistedCount > 0
        && !out.events?.every((event) => event.encoding === 'subjective-receipt' || event.skipped || event.replayed)) {
      indexAfterWrite({ ok: true, replayed: false });
    }
    return out;
  }

  // ---------------------------------------------------------------------
  // M2-01 consolidate — the isolated per-handle service, gated by THIS
  // handle's Session Gate on every entry. The gate is the authority for
  // session/channel/owner; the authorization generation token comes from the
  // gate binding's accepted shared generation (or the owner:desk fallback),
  // never from the caller. `scope`/`recordIds` are the design's optional
  // consolidate fields: scope must be the literal owner:desk and recordIds is
  // an allow-list for records the explicit plan may change.
  // ---------------------------------------------------------------------
  function consolidateGenerationOf(sessionId) {
    if (typeof consolidateGeneration === 'function') {
      try {
        return consolidateGeneration(sessionId);
      } catch {
        return undefined;
      }
    }
    try {
      const binding = gate.getBinding(sessionId);
      if (!binding) return undefined;
      const shared = binding.sharedGeneration;
      if (shared === null || shared === undefined) return 'owner:desk:unshared';
      return `shared:${typeof shared}:${String(shared)}`;
    } catch {
      return undefined;
    }
  }

  function consolidateModeOf(raw) {
    if (raw === undefined || raw === null) return null;
    if (raw === 'dryRun' || raw === 'dry_run' || raw === 'dry-run') return 'dryRun';
    if (raw === 'apply') return 'apply';
    if (raw === 'rollback') return 'rollback';
    return undefined;
  }

  function redactConsolidateChangeSet(changeSet) {
    if (!isPlainObject(changeSet)) return changeSet;
    const { generation: _generation, ...rest } = changeSet;
    return rest;
  }

  function redactConsolidateResult(out) {
    if (!isPlainObject(out) || !isPlainObject(out.changeSet)) return out;
    return { ...out, changeSet: redactConsolidateChangeSet(out.changeSet) };
  }

  function consolidateRequestOf(args) {
    const nested = isPlainObject(args.plan) ? { ...args.plan } : {};
    const merged = { ...nested, ...args };
    delete merged.plan;
    delete merged.mode;
    delete merged.dryRun;
    delete merged.rollback;
    merged.ownerId = descriptor.ownerId;
    merged.sessionId = args.sessionId;
    merged.context = args.context;
    merged.channelId = OWNER_DESK_CHANNEL;
    merged.generation = consolidateGenerationOf(args.sessionId);
    return merged;
  }

  function consolidateIndexAfterSuccess(out) {
    if (!indexer || typeof indexer.catchUp !== 'function') return;
    try {
      const indexed = indexer.catchUp();
      if (isThenable(indexed)) {
        out.index = { ok: false, code: 'UNAVAILABLE', detail: 'indexer must be synchronous' };
        return;
      }
      out.index = indexed;
    } catch (error) {
      noteError(state, 'consolidate.index', error);
      out.index = { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error) };
    }
  }

  function consolidateCall(mode, args = {}) {
    if (!isPlainObject(args)) {
      return { ok: false, code: 'INVALID', detail: 'consolidate expects an object argument' };
    }
    const verdict = authorize(args);
    if (!verdict.allowed) return deniedWrite(verdict);
    if (isGlobalAutoPaused(repository)) {
      return { ok: false, code: NOT_OWNER, reason: 'global-paused' };
    }
    if (!consolidateService) {
      return { ok: false, code: 'UNAVAILABLE', detail: 'consolidate service is not configured' };
    }
    try {
      const request = consolidateRequestOf(args);
      if (request.scope !== undefined) {
        if (request.scope !== OWNER_DESK_CHANNEL) {
          return { ok: false, code: 'INVALID', detail: "consolidate scope must be 'owner:desk'" };
        }
        delete request.scope;
      }
      let out;
      if (mode === 'dryRun') {
        out = consolidateService.dryRun(request);
      } else if (mode === 'apply') {
        out = consolidateService.apply(request);
      } else {
        const changeSetId = typeof request.changeSetId === 'string' && request.changeSetId.length > 0
          ? request.changeSetId
          : (typeof request.rollback === 'string' ? request.rollback : undefined);
        if (typeof changeSetId !== 'string' || changeSetId.length === 0) {
          return { ok: false, code: 'INVALID', detail: 'consolidate rollback requires changeSetId' };
        }
        out = consolidateService.rollback(changeSetId, request);
      }
      if (isThenable(out)) {
        return { ok: false, code: 'UNAVAILABLE', detail: 'consolidate service must be synchronous' };
      }
      if (!isPlainObject(out)) {
        return { ok: false, code: 'UNAVAILABLE', detail: 'consolidate service returned no result' };
      }
      if (out.ok === true && mode !== 'dryRun' && out.replayed !== true) {
        consolidateIndexAfterSuccess(out);
      }
      return redactConsolidateResult(out);
    } catch (error) {
      noteError(state, `consolidate.${mode}`, error);
      return { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error) };
    }
  }

  function consolidate(args = {}) {
    if (!isPlainObject(args)) {
      return { ok: false, code: 'INVALID', detail: 'consolidate expects an object argument' };
    }
    let mode = consolidateModeOf(args.mode);
    if (mode === undefined) {
      return { ok: false, code: 'INVALID', detail: 'consolidate mode must be dryRun | apply | rollback' };
    }
    if (mode === null) {
      if (args.dryRun === true || (isPlainObject(args.plan) && args.plan.dryRun === true)) {
        mode = 'dryRun';
      } else if (args.rollback !== undefined || args.changeSetId !== undefined) {
        mode = 'rollback';
      } else {
        mode = 'apply';
      }
    }
    return consolidateCall(mode, args);
  }

  /**
   * A change-set view belongs to one owner + one calling session. The gate
   * has already authorized the caller; this still keeps another bound
   * session's change sets out of its get/list/verify views.
   */
  function consolidateChangeSetVisible(changeSet, args) {
    if (!isPlainObject(changeSet)) return false;
    if (
      typeof descriptor.ownerId === 'string'
      && descriptor.ownerId.length > 0
      && changeSet.ownerId !== descriptor.ownerId
    ) {
      return false;
    }
    return changeSet.sessionId === args.sessionId;
  }

  function consolidateReadCall(method, args = {}) {
    if (!isPlainObject(args)) {
      return { ok: false, code: 'INVALID', detail: `${method} expects an object argument` };
    }
    const verdict = authorize(args);
    if (!verdict.allowed) return { ok: false, code: NOT_OWNER, reason: verdict.reason };
    if (!consolidateService) {
      return { ok: false, code: 'UNAVAILABLE', detail: 'consolidate service is not configured' };
    }
    try {
      const changeSetId = typeof args.changeSetId === 'string' && args.changeSetId.length > 0
        ? args.changeSetId
        : (typeof args.id === 'string' && args.id.length > 0 ? args.id : undefined);
      if (method === 'getChangeSet') {
        const changeSet = consolidateService.getChangeSet(changeSetId);
        if (!consolidateChangeSetVisible(changeSet, args)) return null;
        return redactConsolidateChangeSet(changeSet);
      }
      if (method === 'listChangeSets') {
        return consolidateService.listChangeSets()
          .filter((changeSet) => consolidateChangeSetVisible(changeSet, args))
          .map(redactConsolidateChangeSet);
      }
      if (method === 'getRevision') return consolidateService.getRevision();
      if (method === 'verifyChangeSet') {
        const changeSet = consolidateService.getChangeSet(changeSetId);
        if (!consolidateChangeSetVisible(changeSet, args)) {
          return { ok: false, code: NOT_OWNER, detail: 'change set is not visible to this session' };
        }
        return consolidateService.verifyChangeSet(changeSetId);
      }
      return { ok: false, code: 'INVALID', detail: `unknown consolidate read method ${String(method)}` };
    } catch (error) {
      noteError(state, `consolidate.${method}`, error);
      return { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error) };
    }
  }

  // ---------------------------------------------------------------------
  // ---------------------------------------------------------------------
  // M2-02 transfer — the six-step snapshot chain via the per-handle
  // transferService. The contract object keeps EXACTLY the six fish method
  // names. Each step is authorized by the service: an owner:desk Session
  // Gate context supplied by the caller, or the owner-confirmed pending fish
  // transfer receipt (descriptor.transferStatus()) while fish has paused
  // sessions. The provider never switches backends itself (no
  // setEnabled/requestConnection/commit here) — fish commits after the owner
  // confirmation flow. Successful removeSource/activate/rollback run a
  // synchronous derived-index catch-up (canonical already committed).
  // ---------------------------------------------------------------------
  function transferUnavailable(detail) {
    return { ok: false, code: 'UNAVAILABLE', detail };
  }

  function transferCall(method, args) {
    if (state.disposed) return { ok: false, code: NOT_OWNER, reason: 'disposed' };
    if (!transferService || typeof transferService[method] !== 'function') {
      return transferUnavailable('transfer service is not configured');
    }
    try {
      const out = transferService[method](...args);
      if (isThenable(out)) return transferUnavailable('transfer service must be synchronous');
      if (
        isPlainObject(out)
        && out.ok === true
        && (method === 'activate' || method === 'removeSource' || method === 'rollback')
      ) {
        consolidateIndexAfterSuccess(out);
      }
      return out;
    } catch (error) {
      noteError(state, `transfer.${method}`, error);
      return transferUnavailable(error?.message ?? String(error));
    }
  }

  /**
   * fish 1.4.7 `transferMemory` only inspects the return value of `stage`
   * (hash/count); it ignores `{ ok: false }` from backup / removeSource /
   * activate and would still call commit() and mark the journal `complete`.
   * At the fish contract boundary a failed step must therefore THROW so the
   * coordinator's try/catch preserves the journal phase and skips commit().
   */
  function contractTransferCall(method, args) {
    const out = transferCall(method, args);
    if (isPlainObject(out) && out.ok === false) {
      const code = typeof out.code === 'string' ? out.code : 'UNAVAILABLE';
      const detail = typeof out.detail === 'string'
        ? out.detail
        : (typeof out.reason === 'string' ? out.reason : 'transfer step failed');
      const error = new Error(`${code}: ${detail}`);
      error.name = 'AssocWeaveTransferError';
      error.code = code;
      error.detail = detail;
      error.method = `transfer.${method}`;
      error.result = out;
      throw error;
    }
    if(method==='freeze'&&out?.ok===true){clearShortTermNamespace?.();choiceReceipts.clear();}
    return out;
  }

  function transferStatus(args = {}) {
    if (state.disposed) return { ok: false, code: NOT_OWNER, reason: 'disposed' };
    if (!transferService || typeof transferService.status !== 'function') {
      return transferUnavailable('transfer service is not configured');
    }
    try {
      const out = transferService.status(isPlainObject(args) ? args : {});
      if (isThenable(out)) return transferUnavailable('transfer service must be synchronous');
      return out;
    } catch (error) {
      noteError(state, 'transfer.status', error);
      return transferUnavailable(error?.message ?? String(error));
    }
  }

  const transfer = Object.freeze({
    freeze: (input) => contractTransferCall('freeze', [input]),
    exportSnapshot: (input) => contractTransferCall('exportSnapshot', [input]),
    backup: (snapshot, transactionId, input) => contractTransferCall('backup', [snapshot, transactionId, input]),
    stage: (snapshot, transactionId, input) => contractTransferCall('stage', [snapshot, transactionId, input]),
    removeSource: (snapshot, transactionId, input) => contractTransferCall('removeSource', [snapshot, transactionId, input]),
    activate: (transactionId, input) => contractTransferCall('activate', [transactionId, input]),
  });

  function dispose() {
    if (state.disposed) return;
    state.disposed = true;
    state.epoch += 1;
    state.disposeCount += 1;
    projectionRuntime.clear();
    activeMetamemory?.dispose();
    shortTerm?.close();
    choiceReceipts.clear();
    if (associationService && typeof associationService.resetSession === 'function') {
      for (const sessionId of associationSessions) {
        associationService.resetSession(sessionId, descriptor.ownerId);
      }
    }
    associationSessions.clear();
    gate.dispose();
  }

  // X-01 provider-private anchor surface (gated + synchronous). These are
  // the same control-service operations as handle.internal.control.*, wrapped
  // with the handle's own authorize() so disposed/transfer-frozen cannot be
  // bypassed. They are not fish contract methods and add no manifest tool.
  function anchorControlCall(method, args = {}) {
    if (!isPlainObject(args)) {
      return { ok: false, code: 'INVALID', detail: 'anchor control expects an object argument' };
    }
    const verdict = authorize(args);
    if (!verdict.allowed) return deniedWrite(verdict);
    if (!controlService || typeof controlService[method] !== 'function') {
      return { ok: false, code: 'UNAVAILABLE', detail: `anchor control ${method} is unavailable` };
    }
    try {
      const out = controlService[method](args);
      if (isThenable(out)) {
        return { ok: false, code: 'UNAVAILABLE', detail: 'anchor control must be synchronous' };
      }
      return out;
    } catch (error) {
      noteError(state, `anchor.${method}`, error);
      return { ok: false, code: 'UNAVAILABLE', detail: error?.message ?? String(error) };
    }
  }

  function anchorPin(args = {}) {
    return isPlainObject(args) ? update({ ...args, action: 'pin' }) : update(args);
  }

  function anchorUnpin(args = {}) {
    return isPlainObject(args) ? update({ ...args, action: 'unpin' }) : update(args);
  }

  function listSafetyNotices(args = {}) {
    return anchorControlCall('listSafetyNotices', args);
  }

  function acknowledgeSafetyNotice(args = {}) {
    return anchorControlCall('acknowledgeSafetyNotice', args);
  }

  function revokeSafetyNotice(args = {}) {
    return anchorControlCall('revokeSafetyNotice', args);
  }

  const handle = {
    // fish's memory-provider runtime.status() reads these two fields from the
    // handle (the compatibility gate only checks provider.manifest). Expose
    // the same frozen provider manifest so status can report the active
    // provider and its capabilities; this is metadata, not an authorization.
    manifest,
    status,
    bindSession,
    releaseSession,
    recall,
    read,
    write,
    update,
    project,
    ingest,
    consolidate,
    transfer,
    dispose,
  };

  // Host-only read-only thought port. No manifest tool, no automatic
  // execution; scope/epoch and approved IDs are bound by the actual handle.
  let activeMetamemory = null, activeMetamemorySession = null;
  async function runMetamemory(args = {}) {
    if (!metamemoryRank || !shortTerm) return {status:'unavailable',segments:0};
    if (activeMetamemory) return {status:'busy',segments:0};
    const scope = {sessionId:args.sessionId,context:args.context};
    const epoch = state.epoch;
    const current = () => stillAuthorized(scope,epoch).allowed &&
      scope.context?.channelId === 'owner:desk';
    if (!current()) return {status:'denied',segments:0};
    let controller;
    try {
      controller = bindMetamemory({handle,sessionId:scope.sessionId,
        approvedIds:args.approvedIds,turnIds:args.turnIds,intent:args.intent,
        openness:args.openness,associationPolicy:metamemoryAssociationPolicy,rank:metamemoryRank,runSegment:args.runSegment,
        isCurrent:current});
      activeMetamemory = controller; activeMetamemorySession = scope.sessionId;
      return await controller.run(args.seedId);
    } catch {return {status:'unavailable',segments:0};}
    finally {controller?.dispose();if(activeMetamemory===controller){activeMetamemory=null;activeMetamemorySession=null;}}
  }

  // Provider-private helpers, invisible to Object.keys(handle). They are
  // not part of fish's contract.
  Object.defineProperty(handle, 'internal', {
    enumerable: false,
    configurable: false,
    writable: false,
    value: Object.freeze({
      metamemory: metamemoryRank && shortTerm ? Object.freeze({run:runMetamemory,cancel:(args={})=>{if(args.sessionId===activeMetamemorySession&&authorize(args).allowed)activeMetamemory?.cancel();}}) : null,
      shortTerm: shortTerm ? Object.freeze({list:shortTermList,get:shortTermGet,discard:shortTermDiscard,clear:shortTermClear,choose:shortTermChoose}) : null,
      open_question: (args) => write({ ...args, action: 'open_question' }),
      appraise_and_commit: (args) => write({ ...args, action: 'appraise_and_commit' }),
      record_anchor: (args) => write({ ...args, action: 'record_anchor' }),
      openQuestion: (args) => write({ ...args, action: 'open_question' }),
      appraiseAndCommit: (args) => write({ ...args, action: 'appraise_and_commit' }),
      recordAnchor: (args) => write({ ...args, action: 'record_anchor' }),
      // M1-05 Context Projection production entry (turn-scope state in this
      // handle closure; gated; no persistence, no touch).
      projectForStep,
      projectionForStep: projectForStep,
      validateProjection,
      // M1-06 owner control plane. Same Session Gate (every method re-checks
      // gate.authorize); not part of fish's 11-method contract.
      // Re-wrap the one debug-only no-arg read from the control service so
      // the exposed handle.internal surface cannot read it without a live
      // owner:desk Session-Gate authorization.
      control: controlService === null
        ? null
        : Object.freeze({ ...controlService, isGloballyPaused: controlGloballyPaused }),
      // X-01 anchor pin/unpin + safety notice (owner:desk; gated; not fish
      // contract methods; no manifest tool is invented here).
      anchor: Object.freeze({
        pin: anchorPin,
        unpin: anchorUnpin,
        pinRecord: anchorPin,
        unpinRecord: anchorUnpin,
        listSafetyNotices,
        list_safety_notices: listSafetyNotices,
        acknowledgeSafetyNotice,
        acknowledge_safety_notice: acknowledgeSafetyNotice,
        ackSafetyNotice: acknowledgeSafetyNotice,
        revokeSafetyNotice,
        revoke_safety_notice: revokeSafetyNotice,
      }),
      anchorPin,
      anchorUnpin,
      listSafetyNotices,
      acknowledgeSafetyNotice,
      revokeSafetyNotice,
      // M2-04 owner settings/audit view-model (view + anchor review queue +
      // audit filters + export/disconnect). Same Session Gate; non-contract.
      // Same no-arg debug getter also lives on the settings service; require
      // a live owner:desk Session-Gate authorization on this exposed surface.
      settings: settingsService === null
        ? null
        : Object.freeze({ ...settingsService, isGloballyPaused: controlGloballyPaused }),
      // X-07 read-only telemetry snapshot (gated, in-memory; never writes).
      metrics: metricsSnapshot,
      metricsSnapshot,
      telemetry: Object.freeze({
        snapshot: metricsSnapshot,
        // X-07 dependency_autonomy: gated real X-08 response intake.
        recordDependencyAutonomy,
      }),
      recordDependencyAutonomy,
      record_dependency_autonomy: recordDependencyAutonomy,
      dependencyAutonomy: Object.freeze({
        record: recordDependencyAutonomy,
        submit: recordDependencyAutonomy,
      }),
      // X-06 #3 read-only rebuildable derived views (gated; no writes).
      views: Object.freeze({
        snapshot: derivedViewsSnapshot,
        rebuild: derivedViewsSnapshot,
        derived: derivedViewsSnapshot,
      }),
      derivedViews: derivedViewsSnapshot,
      // M15-01 provider-private maintenance entry (gated; caller supplies now;
      // no interval/timer is created here).
      maintenance: Object.freeze({
        runDecay,
        // G1: provider-owned combined lazy/low-peak round (watermark-throttled
        // via aw_meta). runAllMaintenance ignores the watermark on purpose.
        runMaintenance: runDueMaintenance,
        runDue: runDueMaintenance,
        runAllMaintenance,
        tick: runDecay,
        // M15-06 encounter TTL sweep (same gate/no timer, caller supplies now).
        sweepEncounters: runEncounterSweep,
        runEncounterSweep,
        expireEncounters: runEncounterSweep,
        runEncounterTtl: runEncounterSweep,
        // M15-10 contradiction expiry (same gate/no timer, owner:desk scope).
        runContradictionExpire,
        expireContradictions: runContradictionExpire,
        expireDue: runContradictionExpire,
        // FM-05 sensitive-card TTL sweep (same gate/no timer).
        runSensitiveCardSweep,
        sweepSensitiveCards: runSensitiveCardSweep,
        sweepSensitiveCardDrafts: runSensitiveCardSweep,
        // M15-03 derived-index maintenance (same gate/no timer). runIndex is
        // catchUp; rebuildIndex recreates the FTS table from canonical.
        runIndex,
        catchUpIndex: runIndex,
        syncIndex: runIndex,
        rebuildIndex,
        indexStatus,
        indexMetrics,
      }),
      runMaintenance: runDueMaintenance,
      runDueMaintenance,
      runAllMaintenance,
      runEncounterSweep,
      runContradictionExpire,
      runSensitiveCardSweep,
      // M15-10 contradiction service views (gated; the write path already
      // opens conflicts in-transaction via conflictsWith).
      contradiction: Object.freeze({
        expireDue: runContradictionExpire,
        expire: runContradictionExpire,
        open: (args) => contradictionCall('open', args),
        resolve: (args) => contradictionCall('resolve', args),
        openFollowUp: (args) => contradictionCall('openFollowUp', args),
        restore: (args) => contradictionCall('restore', args),
        supersede: (args) => contradictionCall('supersede', args),
      }),
      // G4 evidence lifecycle (gated; owner:desk channel pinned; actor
      // normalised to owner | her by evidenceLifecycleCall).
      evidence: Object.freeze({
        retract: (args) => evidenceLifecycleCall('retractEvidence', args),
        retractEvidence: (args) => evidenceLifecycleCall('retractEvidence', args),
        markStale: (args) => evidenceLifecycleCall('markEvidenceStale', args),
        markEvidenceStale: (args) => evidenceLifecycleCall('markEvidenceStale', args),
        stale: (args) => evidenceLifecycleCall('markEvidenceStale', args),
        restore: (args) => evidenceLifecycleCall('restoreEvidence', args),
        restoreEvidence: (args) => evidenceLifecycleCall('restoreEvidence', args),
        review: (args) => evidenceLifecycleCall('restoreEvidence', args),
        reviewEvidence: (args) => evidenceLifecycleCall('restoreEvidence', args),
      }),
      // M15-03 read-only candidate search. M15-04 recalls consume the same
      // indexer via provider-injected serviceOptions; this gated handle path
      // stays a provider-private search entry.
      index: Object.freeze({
        search: indexSearch,
        status: indexStatus,
        metrics: indexMetrics,
        // M15-03: await the deferred single-flight auto catch-up drain;
        // schedulerStats exposes {scheduled,pending,runs,lastError} for debug.
        whenIdle: () => (indexScheduler === null
          ? Promise.resolve()
          : indexScheduler.whenIdle()),
        schedulerStats: (args = {}) => {
          const verdict = authorize(isPlainObject(args) ? args : {});
          if (!verdict.allowed) return null;
          return indexScheduler === null ? null : indexScheduler.stats();
        },
      }),
      // M15-02 curiosity_touch (gated; attemptId → opKey; provider-owned
      // injectedRecordIds / inquiry-evidence turn context overrides caller data).
      curiosity_touch: curiosityTouch,
      curiosityTouch,
      assocweave_touch: curiosityTouch,
      tools: Object.freeze({ assocweave_touch: curiosityTouch }),
      noteTurnContext,
      getTurnContext,
      turnContext: Object.freeze({ add: noteTurnContext, get: getTurnContext }),
      // M15-09 inquiry budget / Evidence validation (gated; no manifest tool).
      begin_inquiry: beginInquiry,
      beginInquiry,
      record_evidence: recordEvidence,
      recordEvidence,
      curiosity_search: curiositySearch,
      curiositySearch,
      curiosity_fetch: curiosityFetch,
      curiosityFetch,
      inquiry: Object.freeze({
        beginInquiry,
        begin_inquiry: beginInquiry,
        recordEvidence,
        record_evidence: recordEvidence,
        search: curiositySearch,
        fetch: curiosityFetch,
      }),
      // M15-05 Association / UnderstandingNote (gated; turn-scope state only).
      associate,
      recordUnderstanding,
      record_understanding: recordUnderstanding,
      association: Object.freeze({
        associate,
        recordUnderstanding,
        record_understanding: recordUnderstanding,
        markCandidate: associationMarkCandidate,
        state: associationState,
      }),
      associationState,
      // M2-03 owner-governed cleanup / export / backup rotation (gated;
      // backup directory is provider-configured, never caller-supplied).
      cleanup: Object.freeze({
        exportData: cleanupExportData,
        exportRecords: cleanupExportData,
        createBackup: cleanupCreateBackup,
        backup: cleanupCreateBackup,
        rotateBackups: cleanupRotateBackups,
        rotate: cleanupRotateBackups,
        listBackups: cleanupListBackups,
        deletionResidual: cleanupDeletionResidual,
        scrubLegacyForgotten: cleanupScrubLegacyForgotten,
      }),
      // M2-01 consolidate service views (all re-check THIS handle's Session
      // Gate). dryRun/apply/rollback are the same entries as
      // handle.consolidate(...); the change-set read views omit the raw
      // authorization generation token.
      consolidate: Object.freeze({
        dryRun: (args) => consolidateCall('dryRun', args),
        dry_run: (args) => consolidateCall('dryRun', args),
        apply: (args) => consolidateCall('apply', args),
        rollback: (args) => consolidateCall('rollback', args),
        getChangeSet: (args) => consolidateReadCall('getChangeSet', args),
        listChangeSets: (args) => consolidateReadCall('listChangeSets', args),
        getRevision: (args) => consolidateReadCall('getRevision', args),
        verifyChangeSet: (args) => consolidateReadCall('verifyChangeSet', args),
      }),
      // M2-02 transfer extra views / recovery. The contract `handle.transfer`
      // keeps EXACTLY the six fish method names; these are provider-private.
      transfer: Object.freeze({
        status: (args) => transferStatus(args),
        rollback: (args) => transferCall('rollback', [args?.transactionId, args]),
        abort: (args) => transferCall('rollback', [args?.transactionId, args]),
      }),
      // M15-06 Encounter inbox (gated; no index scheduling, no touch).
      recordEncounter,
      record_encounter: recordEncounter,
      encounterSweep: runEncounterSweep,
      encounter: Object.freeze({
        recordEncounter,
        record_encounter: recordEncounter,
        sparkEncounter,
        spark_encounter: sparkEncounter,
        spark: sparkEncounter,
        ignoreEncounter,
        ignore_encounter: ignoreEncounter,
        ignore: ignoreEncounter,
        sweep: runEncounterSweep,
        sweepExpired: runEncounterSweep,
        sweep_encounter_ttl: runEncounterSweep,
        markDistraction: markEncounterDistraction,
        mark_distraction: markEncounterDistraction,
        distraction: markEncounterDistraction,
      }),
    }),
  });
  Object.defineProperty(handle, '__debug', {
    enumerable: false,
    configurable: false,
    writable: false,
    value: () => {
      let connected = false;
      try {
        connected = Boolean(status().connected);
      } catch {
        connected = false;
      }
      return {
        disposed: state.disposed,
        disposeCount: state.disposeCount,
        lastError: state.lastError,
        connected,
        gate: gate.__debug(),
        projection: projectionRuntime.__debug(),
        maintenance: Object.freeze({
          scheduler: maintenanceScheduler && typeof maintenanceScheduler.__debug === 'function'
            ? maintenanceScheduler.__debug()
            : null,
          lastAuto: state.lastMaintenance,
        }),
        // FM-09: lets the plugin entry skip the await when the deferred
        // index scheduler is provably idle (pending=false, scheduled=false)
        // so an idle unload still closes SQLite synchronously.
        indexScheduler: indexScheduler && typeof indexScheduler.stats === 'function'
          ? indexScheduler.stats()
          : null,
        recall: recallBridge && typeof recallBridge.__debug === 'function'
          ? recallBridge.__debug()
          : null,
      };
    },
  });

  return handle;
}

export { HANDLE_METHODS, TRANSFER_METHODS };
