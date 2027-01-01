/**
 * M1-03 — real fishMemory provider adapter (owner:desk only).
 *
 * `createAssocWeaveProvider({ repository | databasePath, ... })` returns the
 * provider object fish registers:
 *
 *   provider.manifest                          fish 1.4.7 compatible manifest
 *   provider.registerConsumer(descriptor)     synchronous -> handle (11 + transfer 6)
 *
 * The Session Gate lives in session-gate.mjs, the handle in handle.mjs, and
 * the write path is the M1-04 write service over a real M1-02 Repository
 * (same synchronous SQLite connection). `handle.write({action, sessionId,
 * context, request})` routes to open_question / appraise_and_commit /
 * record_anchor.
 *
 * M1-05 recall/projection: an injected recallPort (or the lazily discovered
 * `src/services/recall-service.mjs`) is used when present; otherwise `recall`
 * returns empty and `read` returns null. The descriptor-bound
 * authorize/sanitizeMemory/isEnabled/isPaused plus a recall deadline
 * (`recallTimeoutMs`, default 500 ms; injectable `recallClock`) are passed as
 * serviceOptions. Context Projection is reachable through
 * handle.internal.projectForStep (provider-private, turn-scope state in the
 * handle closure; see src/provider/projection-runtime.mjs).
 *
 * M15-03 Indexer: a real Repository exposes getRawConnection(), so this
 * provider creates the derived FTS5 indexer over the same connection (no
 * timer, no external service, no new dependency). A successful non-replayed
 * handle.write triggers a best-effort post-commit catchUp; indexing failure
 * never changes the committed write result and is retried by
 * handle.internal.maintenance.runIndex / rebuildIndex (or
 * provider.runIndexMaintenance). sqlite-vec is optional: when unavailable the
 * indexer reports it and stays on FTS5 + keyword fallback.
 *
 * M15-05 Association / UnderstandingNote: one shared, in-memory, turn-scope
 * `associationService` is created per provider. Its candidates never enter a
 * canonical table; the same instance is injected into the write service so a
 * gated appraise_and_commit can create/strengthen an AssociationEdge from an
 * associationCandidateId. The handle exposes the operator-gated internal
 * entries (associate / record_understanding).
 *
 * M15-06 Encounter: one shared `encounterService` over the same repository and
 * write service. record_encounter writes only aw_encounter; spark delegates to
 * writeService.openQuestion(origin='encounter') under its curiosity gate and a
 * per-UTC-day cap; the TTL sweep is reached through the gated
 * handle.internal.maintenance.runEncounterSweep / provider
 * .runEncounterMaintenance. No timer is created.
 *
 * M15-09 inquiry budget: the shared write service also exposes begin_inquiry
 * / record_evidence / curiosity_search / curiosity_fetch, reachable through
 * the gated handle.internal entries. Search/fetch only call an injected
 * searchTransport / fetchTransport (no real network here); no manifest tool
 * is added while M0-07 / DEC-09 remain open.
 *
 * M15-08 Shared / fallback: one shared policy is created per provider and
 * handed to every handle's Session Gate. Default (no sharedReader /
 * sharedPolicy) is `createSharedPolicy()` => sharedKnown:false, owner:desk
 * only — a fallback, NOT a shared-state verdict (M0-06 pending, DEC-08
 * undecided). An injected reader (the test seam for the future API) is
 * re-read on every bind/authorize; shared=true, revoke, a changed generation,
 * throw/timeout or missing fields all fail closed. Every handle path that
 * reads/writes memory (recall/read/write/projection/control/...) already goes
 * through gate.authorize, so the check is on each of those paths.
 *
 * M2-01 consolidate: one consolidate service per handle over the same
 * repository. It is bound to THIS handle's Session Gate (authorize +
 * generation + enabled), and its plan/dryRun/apply/rollback entries are only
 * reachable through the gated handle.consolidate / handle.internal.consolidate
 * entries below; a successful apply/rollback runs a synchronous index
 * catch-up (canonical is already committed; an index failure never rolls the
 * canonical state back).
 *
 * M2-02 transfer: one transfer service per handle implements fish's six
 * transfer methods (freeze → exportSnapshot → backup → stage → removeSource →
 * activate). Its snapshot is a dsh.memory-snapshot v1 whose extensions.
 * fishMemory.tables preserve the full canonical dump (tombstones, forgotten
 * rows, anchor/curiosity/touch fields, provenance, unknown columns/fields).
 * Every step is owner authorised (owner:desk Session Gate context or the
 * owner-confirmed descriptor.transferStatus() receipt while fish has paused
 * sessions); the provider never switches backends on its own. A successful
 * removeSource / activate / rollback runs a synchronous index catch-up.
 *
 * FM-03: project / ingest write an event-ID-addressed ledger row plus one
 * provisional episodic record in the same SQLite transaction. A repeat of the
 * same event ID is a replay (never a rewrite); a persistence failure throws so
 * fish's replay loop never writes its memory-sync.json cursor. See
 * src/services/event-ledger.mjs.
 *
 * Not wired yet (gate-checked skeleton, never writes): update.
 */

import {
  CAPABILITIES_SNAPSHOT,
  MEMORY_PROTOCOL_SNAPSHOT,
  MEMORY_VERSION_SNAPSHOT,
  OWNER_DESK_CHANNEL,
} from '../contract/contract-shape.mjs';
import { createWriteService } from '../services/write-service.mjs';
import { createAssociationService } from '../services/association-service.mjs';
import { createEncounterService } from '../services/encounter-service.mjs';
import { createControlService } from '../services/control-service.mjs';
import { createCuriosityDecay } from '../services/curiosity-decay.mjs';
import { createTouchService } from '../services/touch-service.mjs';
import { createCleanupService } from '../services/cleanup-service.mjs';
import { createSettingsService } from '../services/settings-service.mjs';
import { createContradictionService } from '../services/contradiction-service.mjs';
import { createEvidenceLifecycleService } from '../services/evidence-lifecycle.mjs';
import { createConsolidateService } from '../services/consolidate-service.mjs';
import { createTransferService } from '../services/transfer-service.mjs';
import { createEventLedgerService } from '../services/event-ledger.mjs';
import { createShortTermMemory } from '../services/short-term-memory.mjs';
import { createIndexer } from '../indexer/indexer.mjs';
import { Repository } from '../storage/repository.mjs';
import { makeMetamemoryRank } from '../services/metamemory-local.mjs';
import { createHandle } from './handle.mjs';
import { createRecallBridge } from './recall-bridge.mjs';
import { createSessionGate, validateDescriptor } from './session-gate.mjs';
import { createSharedPolicy } from '../services/shared-policy.mjs';
import { createMaintenanceScheduler } from './maintenance-scheduler.mjs';
import { createTelemetryCollector } from '../telemetry/collector.mjs';
import { createNamespacedProvider } from './namespace-router.mjs';

export const PROVIDER_ID = 'assoc-weave-m1';
export const BACKEND_ID = PROVIDER_ID;
/** Default scan deadline for recall; prevents an unbounded synchronous scan. */
export const DEFAULT_RECALL_TIMEOUT_MS = 500;

/** M15-02 provider-private tool proposal (fish manifest.tools). */
export const ASSOC_WEAVE_PRIVATE_TOOLS = Object.freeze(['assocweave_touch']);

/** Manifest: 12 capability snapshot, private touch tool proposal, legal provider id. */
export const ASSOC_WEAVE_M1_MANIFEST = Object.freeze({
  protocol: MEMORY_PROTOCOL_SNAPSHOT,
  version: MEMORY_VERSION_SNAPSHOT,
  provider: PROVIDER_ID,
  backend: BACKEND_ID,
  label: 'AssocWeave',
  capabilities: CAPABILITIES_SNAPSHOT,
  tools: ASSOC_WEAVE_PRIVATE_TOOLS,
});

function assertRepositoryShape(repository) {
  if (
    !repository
    || typeof repository !== 'object'
    || typeof repository.executeOperation !== 'function'
    || typeof repository.getQuestion !== 'function'
  ) {
    throw new TypeError(
      'createAssocWeaveProvider: repository must be a Repository-compatible store',
    );
  }
}

/**
 * @param {{
 *   repository?: object,
 *   databasePath?: string,
 *   now?: unknown,
 *   newId?: (prefix: string) => string,
 *   confidencePolicy?: Function,
 *   policyVersion?: string,
 *   allowActive?: boolean,
 *   writeService?: object,
 *   recallPort?: object | null,
 *   recallService?: object | null,
 *   recallTimeoutMs?: number,
 *   recallClock?: () => number,
 *   subjectiveEncoding?: boolean, // P0 opt-in: durable receipt, explicit appraisal only
 *   semanticRecall?: boolean, // P0 opt-in: local concept cue expansion
 *   manifest?: object,
 *   curiosityDecay?: { run: Function },
 *   coolingAfterMs?: number,
 *   dormantAfterMs?: number,
 *   coolingFloorEnabled?: boolean,
 *   coolingFloorThreshold?: number | null,
 *   decayScope?: string | null,
 *   indexer?: object | null,
 *   associationService?: object,
 *   encounterService?: object | null,
 *   encounterTtlMs?: number,
 *   searchTransport?: Function | {search?: Function, fetch?: Function},
 *   fetchTransport?: Function,
 *   inquiryBudget?: {search?: number, fetch?: number},
 *   dailyAutoInquiryLimit?: number,
 *   backupDirectory?: string,
 *   backupKeep?: number,
 *   backupMaxAgeDays?: number,
 *   transferBackupDirectory?: string,
 *   dataPath?: string,
 *   sharedPolicy?: object,
 *   sharedReader?: Function | { read: Function },
 *   sharedTimeoutMs?: number,
 *   sharedClock?: () => number,
 *   contradictionService?: object | null,
 *   evidenceLifecycleService?: object | null,
 *   maintenanceScheduler?: object,
 *   maintenanceLazyIntervalMs?: number,
 *   maintenanceLowPeakHoursUtc?: number[],
 *   telemetry?: object | null,
 * }} [options]
 */
export function createAssocWeaveProvider(options = {}) {
  return createNamespacedProvider(options, createSingleNamespaceProvider);
}

function createSingleNamespaceProvider(options = {}) {
  const opts = options ?? {};
  const shortTermEnabled = opts.subjectiveEncoding === true && opts.shortTermMemory === true;
  // Explicit host-only opt-in; no model scan/download or automatic recall.
  const associationPolicy = opts.metamemory?.associationPolicy === undefined ? 'legacy' : opts.metamemory.associationPolicy;
  const metamemoryRank = shortTermEnabled && opts.metamemory?.enabled === true
    ? makeMetamemoryRank({modelDir: opts.metamemory.modelDir, python: opts.metamemory.python,
        timeoutMs: opts.metamemory.timeoutMs, associationPolicy}) : null;
  const shortTermBuffers = new Set();
  const clearShortTermNamespace = () => {for(const buffer of shortTermBuffers)buffer.clear();};
  const sharedPolicy = resolveProviderSharedPolicy(opts);
  const recallTimeoutMs = Number.isFinite(opts.recallTimeoutMs) && opts.recallTimeoutMs > 0
    ? opts.recallTimeoutMs
    : DEFAULT_RECALL_TIMEOUT_MS;
  const recallClock = typeof opts.recallClock === 'function' ? opts.recallClock : undefined;

  // M2-04 settings view: display the provider-owned data path when it is
  // known. A caller-supplied Repository has no path accessor, so it stays null
  // (never guessed / never filled from cwd or a fish path).
  const settingsDataPath = typeof opts.dataPath === 'string' && opts.dataPath.length > 0
    ? opts.dataPath
    : (typeof opts.databasePath === 'string' && opts.databasePath.length > 0
      ? opts.databasePath
      : null);

  let repository = opts.repository ?? null;
  let ownsRepository = false;
  if (repository) {
    assertRepositoryShape(repository);
  } else {
    if (typeof opts.databasePath !== 'string' || opts.databasePath.length === 0) {
      throw new TypeError(
        'createAssocWeaveProvider requires options.repository or a non-empty options.databasePath',
      );
    }
    if (opts.now === undefined) repository = new Repository(opts.databasePath);
    else repository = new Repository(opts.databasePath, { now: opts.now });
    ownsRepository = true;
  }

  // X-07 telemetry: PER-OWNER in-memory collectors. The ownerId is the
  // isolation boundary for handle.internal.metrics — a shared provider-level
  // collector would leak A's recordId/opKey to B's handle.
  // Default = one bounded collector per descriptor.ownerId. `null` disables.
  // A factory `(ownerId) => collector` or a collector object may be injected;
  // a plain object is caller-managed and shared by design (use a factory when
  // serving multiple owners).
  const ownerTelemetry = new Map();
  let telemetryFactory;
  if (opts.telemetry === undefined) {
    telemetryFactory = () => createTelemetryCollector({ now: opts.now });
  } else if (opts.telemetry === null) {
    telemetryFactory = () => null;
  } else if (typeof opts.telemetry === 'function') {
    telemetryFactory = (ownerId) => opts.telemetry(ownerId);
  } else if (
    typeof opts.telemetry === 'object'
    && typeof opts.telemetry.emit === 'function'
    && typeof opts.telemetry.snapshot === 'function'
  ) {
    telemetryFactory = () => opts.telemetry;
  } else {
    throw new TypeError(
      'createAssocWeaveProvider: telemetry must be a factory, an emit()/snapshot() object, or null',
    );
  }
  function ownerTelemetryFor(ownerId) {
    const key = typeof ownerId === 'string' && ownerId.length > 0 ? ownerId : '\u0000';
    if (!ownerTelemetry.has(key)) ownerTelemetry.set(key, telemetryFactory(key));
    return ownerTelemetry.get(key);
  }

  // M15-05: one turn-scope Association Engine per provider. Its in-memory
  // state is keyed by sessionId/turnId and never becomes a canonical table.
  // The shared write service resolves associationCandidateId through it.
  const associationService = opts.associationService ?? createAssociationService({
    store: repository,
    ...(opts.now === undefined ? {} : { now: opts.now }),
    ...(opts.newId === undefined ? {} : { newId: opts.newId }),
    ...(opts.policyVersion === undefined ? {} : { policyVersion: opts.policyVersion }),
  });
  const writeService = opts.writeService ?? createWriteService({
    store: repository,
    ...(opts.now === undefined ? {} : { now: opts.now }),
    ...(opts.newId === undefined ? {} : { newId: opts.newId }),
    ...(opts.confidencePolicy === undefined ? {} : { confidencePolicy: opts.confidencePolicy }),
    ...(opts.policyVersion === undefined ? {} : { policyVersion: opts.policyVersion }),
    ...(opts.allowActive === undefined ? {} : { allowActive: opts.allowActive }),
    ...(opts.searchTransport === undefined ? {} : { searchTransport: opts.searchTransport }),
    ...(opts.fetchTransport === undefined ? {} : { fetchTransport: opts.fetchTransport }),
    ...(opts.inquiryBudget === undefined ? {} : { inquiryBudget: opts.inquiryBudget }),
    ...(opts.dailyAutoInquiryLimit === undefined
      ? {}
      : { dailyAutoInquiryLimit: opts.dailyAutoInquiryLimit }),
    associationService,
  });

  // FM-03: event-ID-addressed project()/ingest() ledger. Small Repository
  // fakes without the ledger methods still construct; the handle then fails
  // project/ingest closed (and THROWS, so fish cannot advance a cursor).
  let eventLedgerService = null;
  if (
    typeof repository.transaction === 'function'
    && typeof repository.getMeta === 'function'
    && typeof repository.setMeta === 'function'
    && typeof repository.listMeta === 'function'
    && typeof repository.insertRecord === 'function'
  ) {
    try {
      eventLedgerService = createEventLedgerService({
        repository,
        subjectiveEncoding: opts.subjectiveEncoding === true,
        ...(writeService && writeService.sensitiveCards
          ? { sensitiveCards: writeService.sensitiveCards }
          : {}),
        ...(opts.now === undefined ? {} : { now: opts.now }),
        ...(opts.newId === undefined ? {} : { newId: opts.newId }),
        ...(opts.policyVersion === undefined ? {} : { policyVersion: opts.policyVersion }),
      });
    } catch {
      eventLedgerService = null;
    }
  }

  // FM-05: startup sweep of expired sensitive-card drafts. A pending card
  // whose TTL elapsed while the process was down is transitioned
  // pending→expired and its writeRequest/preview/categories are scrubbed as
  // soon as the provider opens its database again — no settings page read is
  // involved. The same sweep also runs in every gated low-frequency
  // maintenance round.
  let startupSensitiveCardSweep = null;
  if (transferPhaseBlocksSweep(repository)) {
    // A transfer journal in any non-terminal phase freezes canonical state;
    // mutating aw_meta (cards/audit) here would invalidate the frozen snapshot
    // content digest / hash verification.
    startupSensitiveCardSweep = {
      ok: true,
      skipped: true,
      reason: 'transfer-frozen',
      expired: [],
      scanned: 0,
    };
  } else {
    try {
      const cards = writeService && writeService.sensitiveCards;
      if (cards && typeof cards.sweepExpired === 'function') {
        startupSensitiveCardSweep = cards.sweepExpired();
      }
    } catch (error) {
      startupSensitiveCardSweep = {
        ok: false,
        code: 'UNAVAILABLE',
        detail: error && typeof error.message === 'string' ? error.message : String(error),
        expired: [],
        scanned: 0,
      };
    }
  }
  let lastSensitiveCardSweep = startupSensitiveCardSweep;

  // M15-06: one shared Encounter inbox/TTL service over the same repository.
  // It needs the same write service (spark delegates to open_question with
  // origin='encounter'); the provider passes the same opts.now to both so
  // their TTL / UTC-day windows agree. No timer is created here.
  if (
    opts.encounterService !== undefined
    && opts.encounterService !== null
    && (typeof opts.encounterService !== 'object'
      || typeof opts.encounterService.recordEncounter !== 'function'
      || typeof opts.encounterService.sweepExpired !== 'function')
  ) {
    throw new TypeError(
      'createAssocWeaveProvider: encounterService must expose recordEncounter() and sweepExpired()',
    );
  }
  const encounterCapable = typeof repository.findEncounters === 'function'
    && typeof repository.getEncounter === 'function'
    && typeof repository.insertEncounter === 'function'
    && typeof repository.updateEncounter === 'function'
    && typeof repository.insertAudit === 'function'
    && writeService !== null
    && typeof writeService.openQuestion === 'function';
  const encounterService = opts.encounterService !== undefined
    ? opts.encounterService
    : (encounterCapable
      ? createEncounterService({
        store: repository,
        writeService,
        ...(opts.now === undefined ? {} : { now: opts.now }),
        ...(opts.newId === undefined ? {} : { newId: opts.newId }),
        ...(opts.policyVersion === undefined ? {} : { policyVersion: opts.policyVersion }),
        ...(opts.encounterTtlMs === undefined ? {} : { ttlMs: opts.encounterTtlMs }),
      })
      : null);

  // M15-01: provider-owned maintenance service, one shared instance over the
  // same repository. No timer is created; the host calls the gated
  // handle.internal.maintenance.runDecay(now) entry (or provider
  // .runMaintenance) on its lazy / low-peak maintenance round.
  if (
    opts.curiosityDecay !== undefined
    && (opts.curiosityDecay === null || typeof opts.curiosityDecay.run !== 'function')
  ) {
    throw new TypeError('createAssocWeaveProvider: curiosityDecay must expose run()');
  }
  // Keep compatibility with small Repository-shaped test stores that only
  // implement the M1 methods: without the record scan/update/audit surface the
  // provider still constructs, and maintenance fails closed with UNAVAILABLE.
  const decayCapable = typeof repository.findRecords === 'function'
    && typeof repository.updateRecord === 'function'
    && typeof repository.insertAudit === 'function';
  const curiosityDecay = opts.curiosityDecay
    ?? (decayCapable
      ? createCuriosityDecay({
        repository,
        ...(opts.now === undefined ? {} : { now: opts.now }),
        ...(opts.newId === undefined ? {} : { newId: opts.newId }),
        ...(opts.policyVersion === undefined ? {} : { policyVersion: opts.policyVersion }),
        ...(opts.coolingAfterMs === undefined ? {} : { coolingAfterMs: opts.coolingAfterMs }),
        ...(opts.dormantAfterMs === undefined ? {} : { dormantAfterMs: opts.dormantAfterMs }),
        ...(opts.coolingFloorEnabled === undefined ? {} : { coolingFloorEnabled: opts.coolingFloorEnabled }),
        ...(opts.coolingFloorThreshold === undefined ? {} : { coolingFloorThreshold: opts.coolingFloorThreshold }),
        ...(opts.decayScope === undefined ? {} : { scope: opts.decayScope }),
      })
      : null);

  // M15-10: one shared contradiction service over the same repository. It is
  // what the gated handle.internal.contradiction.* entries and the automatic
  // expireDue maintenance use. Small Repository-shaped fakes without the
  // contradiction surface still construct; the handle reports UNAVAILABLE.
  let contradictionService = opts.contradictionService ?? null;
  if (opts.contradictionService === undefined && contradictionCapable(repository)) {
    try {
      contradictionService = createContradictionService({
        repository,
        ...(opts.now === undefined ? {} : { now: opts.now }),
        ...(opts.newId === undefined ? {} : { newId: opts.newId }),
        ...(opts.policyVersion === undefined ? {} : { policyVersion: opts.policyVersion }),
      });
    } catch {
      contradictionService = null;
    }
  }

  // G4: one shared evidence lifecycle service (retract / stale / restore by
  // review) over the same repository. The handle exposes it only through the
  // gated handle.internal.evidence.* entries; small Repository-shaped fakes
  // without transaction/getEvidence still construct (entry reports UNAVAILABLE).
  let evidenceLifecycleService = opts.evidenceLifecycleService ?? null;
  if (
    opts.evidenceLifecycleService === undefined
    && repository
    && typeof repository.transaction === 'function'
    && typeof repository.getEvidence === 'function'
  ) {
    try {
      evidenceLifecycleService = createEvidenceLifecycleService({
        repository,
        ...(opts.now === undefined ? {} : { now: opts.now }),
        ...(opts.newId === undefined ? {} : { newId: opts.newId }),
        ...(opts.policyVersion === undefined ? {} : { policyVersion: opts.policyVersion }),
      });
    } catch {
      evidenceLifecycleService = null;
    }
  }

  // G1: provider-shared maintenance scheduler. Its state is the persisted
  // aw_meta watermark (one rolling lazy interval, one low-peak UTC-day sweep);
  // no timer is created. The handle still owns every authorization check.
  let maintenanceScheduler = opts.maintenanceScheduler;
  if (maintenanceScheduler === undefined) {
    maintenanceScheduler = createMaintenanceScheduler({
      store: repository,
      now: opts.now,
      ...(opts.maintenanceLazyIntervalMs === undefined
        ? {}
        : { lazyIntervalMs: opts.maintenanceLazyIntervalMs }),
      ...(opts.maintenanceLowPeakHoursUtc === undefined
        ? {}
        : { lowPeakHoursUtc: opts.maintenanceLowPeakHoursUtc }),
    });
  } else if (
    maintenanceScheduler === null
    || typeof maintenanceScheduler !== 'object'
    || typeof maintenanceScheduler.plan !== 'function'
  ) {
    throw new TypeError('createAssocWeaveProvider: maintenanceScheduler must expose plan()');
  }

  // M15-03: derived-index maintenance over the same repository/connection.
  // Only the real M1-02 Repository exposes getRawConnection(); small
  // Repository-shaped fakes still construct and simply have no indexer. FTS
  // DDL is lazy; construction only installs the small derived FM-11 dirty
  // queue (best effort, failure falls back to the full diff), so it is never
  // a startup dependency. opts.indexer injects a test double; null explicitly
  // disables it.
  if (
    opts.indexer !== undefined
    && opts.indexer !== null
    && (typeof opts.indexer !== 'object'
      || typeof opts.indexer.catchUp !== 'function'
      || typeof opts.indexer.search !== 'function')
  ) {
    throw new TypeError('createAssocWeaveProvider: indexer must expose catchUp() and search()');
  }
  let indexer = null;
  if (opts.indexer !== undefined) {
    indexer = opts.indexer;
  } else if (typeof repository.getRawConnection === 'function') {
    try {
      indexer = createIndexer({
        repository,
        ...(opts.now === undefined ? {} : { now: opts.now }),
      });
    } catch {
      // Derived index only: construction/failure must not block the provider.
      indexer = null;
    }
  }

  const manifest = Object.freeze(opts.manifest ?? (opts.subjectiveEncoding === true
    ? { ...ASSOC_WEAVE_M1_MANIFEST, tools: Object.freeze([...ASSOC_WEAVE_PRIVATE_TOOLS, 'assocweave_choose', ...(shortTermEnabled ? ['assocweave_recent'] : [])]) }
    : ASSOC_WEAVE_M1_MANIFEST));
  /** @type {Set<object>} */
  const handles = new Set();
  /** @type {Set<object>} */
  const recallBridges = new Set();
  let registrations = 0;
  let disposedHandles = 0;
  let disposedRecallBridges = 0;
  let closed = false;

  /**
   * fish calls this synchronously and expects the handle right back.
   * Descriptor data errors throw; every runtime check fails closed instead.
   */
  function registerConsumer(descriptor) {
    if (closed) throw new Error('fishMemory provider is closed');
    validateDescriptor(descriptor);
    registrations += 1;
    const telemetry = ownerTelemetryFor(descriptor.ownerId);
    const gate = createSessionGate(descriptor, { sharedPolicy });
    // M2-02 freeze: an unfinished transfer journal freezes THIS owner handle.
    // The Session Gate is shared by every provider entrance (including the
    // settings service and the handle's direct gate.authorize call sites), so
    // wrap it once here instead of patching individual services. The transfer
    // service itself uses rawGateAuthorize: its own steps must still run while
    // the journal is frozen.
    const rawGateAuthorize = gate.authorize.bind(gate);
    let transferService = null;
    gate.authorize = (sessionId, context) => {
      if (transferService && typeof transferService.isFrozen === 'function') {
        try {
          if (transferService.isFrozen()) return { allowed: false, reason: 'transfer-frozen' };
        } catch {
          return { allowed: false, reason: 'transfer-frozen' };
        }
      }
      return rawGateAuthorize(sessionId, context);
    };
    // Bind the M1-05 recall service to this descriptor's sanitizer and to
    // this handle's Session Gate. Passing these matches the recall-service
    // header contract (authorize / sanitizeMemory / isEnabled / isPaused).
    const recallBridge = createRecallBridge({
      repository,
      now: opts.now,
      recallPort: opts.recallPort ?? opts.recallService ?? null,
      serviceOptions: {
        sanitizeMemory:
          typeof descriptor.sanitizeMemory === 'function' ? descriptor.sanitizeMemory : undefined,
        authorize: (request) => gate.authorize(request?.sessionId, request?.context),
        isEnabled: () => descriptor.isEnabled(),
        isPaused: () => descriptor.isPaused(),
        // M1-05 review R2-M1-05-B: without this the recall service's deadline
        // is disabled (timeoutMs default null) and a slow scan never yields.
        timeoutMs: recallTimeoutMs,
        ...(recallClock === undefined ? {} : { clock: recallClock }),
        // M15-04: use the M15-03 derived indexer as the recall candidate
        // source (recall re-hydrates + re-applies its own hard filters).
        ...(indexer === null ? {} : { indexer }),
        semanticRecall: opts.semanticRecall === true,
        // X-07: recall-service emits candidate/mode and DNM-filter events.
        telemetry,
      },
    });
    recallBridges.add(recallBridge);
    // M1-06 owner control plane: same repository, authorized by THIS handle's
    // Session Gate on every call. It is exposed only as the non-contract
    // `handle.internal.control` (fish 1.4.7 has no control methods).
    const controlService = createControlService({
      store: repository,
      now: opts.now,
      newId: opts.newId,
      policyVersion: opts.policyVersion,
      telemetry,
      authorize: (request) => gate.authorize(request?.sessionId, request?.context),
      // Owner isolation: this core is scoped to a single consumer namespace;
      // cards additionally remain scoped to descriptor.ownerId.
      ...(typeof descriptor.ownerId === 'string' && descriptor.ownerId.length > 0
        ? { ownerId: descriptor.ownerId }
        : {}),
      // M1-07: the same card service writeService gates on. This is also what
      // makes handle.internal.control.listSensitiveCards/resolveSensitiveCard
      // act on the pending cards created by handle.write.
      ...(writeService && writeService.sensitiveCards
        ? { sensitiveCards: writeService.sensitiveCards }
        : { writeService }),
    });
    // M2-03 owner-governed cleanup/export/backup. One instance per handle so
    // every call is authorized by THIS descriptor's Session Gate. The
    // visibility probe makes deletion_residual also account for association
    // turn-state (read-time canonical guard) in addition to canonical/FTS.
    const cleanupCapable = typeof repository.getRecord === 'function'
      && typeof repository.findRecords === 'function'
      && typeof repository.getTombstone === 'function';
    const cleanupService = cleanupCapable
      ? createCleanupService({
        store: repository,
        indexer: indexer ?? null,
        now: opts.now,
        newId: opts.newId,
        policyVersion: opts.policyVersion,
        authorize: (request) => gate.authorize(request?.sessionId, request?.context),
        isEnabled: () => descriptor.isEnabled(),
        visibilityProbe: (recordId) => {
          try {
            return typeof associationService.exposesRecord === 'function'
              && associationService.exposesRecord(recordId) === true;
          } catch {
            return true; // fail closed: an unverifiable association state is residue
          }
        },
        ...(opts.backupDirectory === undefined ? {} : { backupDirectory: opts.backupDirectory }),
        ...(opts.backupKeep === undefined ? {} : { backupKeep: opts.backupKeep }),
        ...(opts.backupMaxAgeDays === undefined ? {} : { backupMaxAgeDays: opts.backupMaxAgeDays }),
      })
      : null;
    // M2-04 owner settings / audit view (view-model + JSON, not an Electron
    // page). Same repository and THIS handle's Session Gate; exposed only as
    // the non-contract handle.internal.settings.
    const settingsService = createSettingsService({
      store: repository,
      control: controlService,
      cleanup: cleanupService,
      gate,
      descriptor,
      now: opts.now,
      newId: opts.newId,
      policyVersion: opts.policyVersion,
      providerId: PROVIDER_ID,
      dataPath: settingsDataPath,
      dataPathSource: settingsDataPath === null
        ? (opts.repository ? 'caller-supplied-repository' : 'unavailable')
        : (typeof opts.dataPath === 'string' && opts.dataPath.length > 0
          ? 'provider.dataPath'
          : 'provider.databasePath'),
      authorize: (request) => gate.authorize(request?.sessionId, request?.context),
    });
    // M15-02 touch contract binding. One tiny touch service per handle (the
    // ownerId used for attemptId → opKey comes from THIS descriptor, never
    // from a caller field). Kept null for Repository-shaped fakes without the
    // record/touch/audit methods, so the handle reports UNAVAILABLE.
    const touchService = typeof repository.getRecord === 'function'
      && typeof repository.updateRecord === 'function'
      && typeof repository.insertTouch === 'function'
      && typeof repository.insertAudit === 'function'
      ? createTouchService({
        store: repository,
        now: opts.now,
        newId: opts.newId,
        policyVersion: opts.policyVersion,
        ownerId: descriptor.ownerId,
      })
      : null;

    // M2-01 consolidate. One service per handle over the same repository, bound
    // to THIS handle's Session Gate. `generation` is an opaque token derived
    // from the gate's accepted shared generation (or the owner:desk fallback
    // when no shared reader exists); a changed shared generation fails closed
    // in gate.authorize and invalidates the old binding. The generation token
    // is recorded with each change set and must still match on rollback.
    const consolidateGenerationFor = (sessionId) => {
      try {
        const binding = gate.getBinding(sessionId);
        if (!binding) return undefined;
        const shared = binding.sharedGeneration;
        if (shared === null || shared === undefined) return 'owner:desk:unshared';
        return `shared:${typeof shared}:${String(shared)}`;
      } catch {
        return undefined;
      }
    };
    let consolidateService = null;
    try {
      if (
        typeof repository.transaction === 'function'
        && typeof repository.executeOperation === 'function'
        && typeof repository.getRecord === 'function'
        && typeof repository.updateRecord === 'function'
        && typeof repository.listRecordEvidence === 'function'
        && typeof repository.linkRecordEvidence === 'function'
        && typeof repository.unlinkEvidence === 'function'
        && typeof repository.getTombstone === 'function'
        && typeof repository.findContradictions === 'function'
        && typeof repository.getContradiction === 'function'
        && typeof repository.updateContradiction === 'function'
        && typeof repository.insertAudit === 'function'
        && typeof repository.findAudits === 'function'
        && typeof repository.getMeta === 'function'
        && typeof repository.setMeta === 'function'
        && typeof repository.listMeta === 'function'
      ) {
        consolidateService = createConsolidateService({
          repository,
          ...(opts.now === undefined ? {} : { now: opts.now }),
          ...(opts.newId === undefined ? {} : { newId: opts.newId }),
          ...(opts.policyVersion === undefined ? {} : { policyVersion: opts.policyVersion }),
          ...(typeof descriptor.ownerId === 'string' && descriptor.ownerId.length > 0
            ? { ownerId: descriptor.ownerId }
            : {}),
          isEnabled: () => descriptor.isEnabled(),
          generation: (request) => consolidateGenerationFor(request.sessionId),
          authorize: (request) => {
            const verdict = gate.authorize(request.sessionId, { channelId: request.channelId });
            if (verdict.allowed !== true) return { allowed: false, reason: verdict.reason };
            return { allowed: true, generation: consolidateGenerationFor(request.sessionId) };
          },
        });
      }
    } catch {
      consolidateService = null;
    }
    // M2-02 transfer six steps. One transfer service per handle: ownerId is
    // this descriptor's owner, providerId is this provider id. Authorization
    // is either the caller-supplied owner:desk Session-Gate context or the
    // owner-confirmed pending fish transfer receipt (descriptor.transferStatus)
    // while fish has paused sessions. backupDirectory is provider-configured:
    // transferBackupDirectory, falling back to the cleanup backupDirectory.
    try {
      const transferDirectory = opts.transferBackupDirectory ?? opts.backupDirectory;
      transferService = createTransferService({
        repository,
        providerId: PROVIDER_ID,
        ...(opts.now === undefined ? {} : { now: opts.now }),
        ...(opts.newId === undefined ? {} : { newId: opts.newId }),
        ...(opts.policyVersion === undefined ? {} : { policyVersion: opts.policyVersion }),
        ...(typeof descriptor.ownerId === 'string' && descriptor.ownerId.length > 0
          ? { ownerId: descriptor.ownerId }
          : {}),
        ...(typeof transferDirectory === 'string' && transferDirectory.length > 0
          ? { backupDirectory: transferDirectory }
          : {}),
        authorize: (request) => rawGateAuthorize(request.sessionId, request.context),
        transferStatus: () => descriptor.transferStatus(),
      });
    } catch {
      transferService = null;
    }
    const shortTerm = shortTermEnabled ? createShortTermMemory({
      now: opts.now, limits: opts.shortTermLimits,
    }) : null;
    if(shortTerm)shortTermBuffers.add(shortTerm);
    const handle = createHandle({
      descriptor,
      shortTerm,
      metamemoryRank,
      metamemoryAssociationPolicy: associationPolicy,
      clearShortTermNamespace,
      manifest,
      gate,
      writeService,
      associationService,
      repository,
      recallBridge,
      controlService,
      settingsService,
      decayService: curiosityDecay,
      touchService,
      indexer,
      encounterService,
      cleanupService,
      contradictionService,
      evidenceLifecycleService,
      maintenanceScheduler,
      eventLedgerService,
      consolidateService,
      consolidateGeneration: consolidateGenerationFor,
      transferService,
      telemetry,
      ...(opts.now === undefined ? {} : { now: opts.now }),
    });
    // FM-10: a disposed handle must stop being retained by this provider.
    // Keep cumulative counters for diagnostics, but drop the live object
    // references (handle + its recall bridge) so a long-lived provider does
    // not accumulate every consumer ever registered.
    let released = false;
    const disposeHandle = handle.dispose;
    handle.dispose = function disposeRegisteredHandle() {
      try {
        disposeHandle();
      } finally {
        if (!released) {
          released = true;
          handles.delete(handle);
          if(shortTerm)shortTermBuffers.delete(shortTerm);
          if (recallBridges.delete(recallBridge)) disposedRecallBridges += 1;
          disposedHandles += 1;
        }
      }
    };
    handles.add(handle);
    return handle;
  }

  /**
   * Release all active handles and, when this provider opened the database
   * itself, close it. A caller-supplied repository stays owned by the caller.
   */
  function close() {
    if (closed) return;
    closed = true;
    for (const handle of handles) {
      try {
        handle.dispose();
      } catch {
        // dispose is idempotent; closing must still finish.
      }
    }
    if (ownsRepository) {
      try {
        repository.close();
      } catch {
        // best-effort close
      }
    }
  }

  function __debug() {
    const bridges = [...recallBridges];
    const lastBridge = bridges.at(-1);
    return {
      providerId: PROVIDER_ID,
      closed,
      ownsRepository,
      registrations,
      handles: handles.size,
      disposedHandles,
      disposedRecallBridges,
      repositoryOpen: typeof repository.isOpen === 'boolean' ? repository.isOpen : null,
      // `recall` = most recently created handle's bridge (single-handle debug
      // shape); all bridges are listed in recallBridges.
      recall: lastBridge ? lastBridge.__debug() : null,
      recallBridges: bridges.map((bridge) => bridge.__debug()),
      indexerConfigured: Boolean(indexer),
      ownerDeskChannel: OWNER_DESK_CHANNEL,
      sharedPolicy: typeof sharedPolicy.__debug === 'function' ? sharedPolicy.__debug() : null,
      // FM-05: the immediate startup expiry sweep result (ok/expired/scanned).
      startupSensitiveCardSweep,
      lastSensitiveCardSweep,
    };
  }

  /**
   * G1 provider-level maintenance entry. It runs the combined owner:desk
   * maintenance round through a live handle's gated
   * `internal.maintenance.runMaintenance`: curiosity_decay + Encounter TTL
   * sweep + contradiction expireDue. The call is throttle-aware via the
   * persisted aw_meta watermarks (lazy once per rolling interval, daily
   * low-peak sweep); `{force:true}` runs the round now. It inherits the same
   * owner:desk Session-Gate authorization and global-pause checks through the
   * handle. `input` is a Time or the same request object the handle entry
   * accepts. No timer is created.
   *
   * The flat cooled/dormant/expired/skipped/errors/scanned fields mirror the
   * decay result for M15-01 compatibility; `decay`, `encounter` and
   * `contradiction` carry each sub-result.
   */
  function runMaintenance(input = {}) {
    if (closed) {
      return {
        ok: false,
        code: 'UNAVAILABLE',
        detail: 'fishMemory provider is closed',
        ran: false,
        reason: null,
        now: null,
        due: null,
        decay: null,
        encounter: null,
        contradiction: null,
        sensitiveCards: null,
        cooled: [],
        dormant: [],
        expired: [],
        skipped: [],
        errors: [],
        scanned: 0,
        replayed: false,
      };
    }
    let firstRefusal = null;
    for (const handle of handles) {
      const result = handle.internal.maintenance.runMaintenance(input);
      if (result && result.ok === true) return result;
      if (firstRefusal === null) firstRefusal = result;
      if (result?.code !== 'NOT_OWNER') return result;
    }
    return firstRefusal ?? {
      ok: false,
      code: 'NOT_OWNER',
      reason: 'not-bound',
      ran: false,
      now: null,
      due: null,
      decay: null,
      encounter: null,
      contradiction: null,
      sensitiveCards: null,
      cooled: [],
      dormant: [],
      expired: [],
      skipped: [],
      errors: [],
      scanned: 0,
      replayed: false,
    };
  }

  /**
   * M15-10 provider-level contradiction expiry convenience. Same gated path
   * as runMaintenance, limited to expireDue. No timer is created.
   */
  function runContradictionMaintenance(input = {}) {
    if (closed) {
      return {
        ok: false,
        code: 'UNAVAILABLE',
        detail: 'fishMemory provider is closed',
        expiredIds: [],
        skippedIds: [],
        scanned: 0,
        replayed: false,
      };
    }
    let firstRefusal = null;
    for (const handle of handles) {
      const result = handle.internal.maintenance.runContradictionExpire(input);
      if (result && result.ok === true) return result;
      if (firstRefusal === null) firstRefusal = result;
      if (result?.code !== 'NOT_OWNER') return result;
    }
    return firstRefusal ?? {
      ok: false,
      code: 'NOT_OWNER',
      reason: 'not-bound',
      expiredIds: [],
      skippedIds: [],
      scanned: 0,
      replayed: false,
    };
  }

  /**
   * M15-03 provider-level index maintenance convenience (catch-up). Like
   * runMaintenance it only calls a live handle's gated
   * `internal.maintenance.runIndex`, so it inherits the Session Gate and the
   * owner global-pause check. No timer is created; the host passes the input
   * (including an optional `now`) on its lazy/low-peak round.
   */
  function runIndexMaintenance(input = {}) {
    if (closed) {
      return {
        ok: false,
        code: 'UNAVAILABLE',
        detail: 'fishMemory provider is closed',
        indexed: [],
        removed: [],
        pending: null,
      };
    }
    let firstRefusal = null;
    for (const handle of handles) {
      const result = handle.internal.maintenance.runIndex(input);
      if (result && result.ok === true) return result;
      if (firstRefusal === null) firstRefusal = result;
      if (result?.code !== 'NOT_OWNER') return result;
    }
    return firstRefusal ?? {
      ok: false,
      code: 'NOT_OWNER',
      reason: 'not-bound',
      indexed: [],
      removed: [],
      pending: null,
    };
  }

  /**
   * M15-06 provider-level encounter TTL maintenance convenience. Like
   * runMaintenance it only calls a live handle's gated
   * `internal.maintenance.runEncounterSweep`, so it inherits the Session Gate
   * and owner global-pause checks. No timer is created; the host passes the
   * input (including an optional `now`) on its lazy/low-peak round.
   */
  function runEncounterMaintenance(input = {}) {
    if (closed) {
      return {
        ok: false,
        code: 'UNAVAILABLE',
        detail: 'fishMemory provider is closed',
        expired: [],
        skipped: [],
        errors: [],
        scanned: 0,
        replayed: false,
      };
    }
    let firstRefusal = null;
    for (const handle of handles) {
      const result = handle.internal.maintenance.runEncounterSweep(input);
      if (result && result.ok === true) return result;
      if (firstRefusal === null) firstRefusal = result;
      if (result?.code !== 'NOT_OWNER') return result;
    }
    return firstRefusal ?? {
      ok: false,
      code: 'NOT_OWNER',
      reason: 'not-bound',
      expired: [],
      skipped: [],
      errors: [],
      scanned: 0,
      replayed: false,
    };
  }

  /**
   * FM-05 provider-level sensitive-card expiry sweep convenience. Same gated
   * path as the other maintenance entries (explicit owner:desk Session-Gate
   * context, or any currently bound owner:desk session), owner global pause
   * honoured, no timer. It only transitions TTL-due pending cards to expired
   * and scrubs their drafts; the TTL semantics are unchanged.
   */
  function runSensitiveCardMaintenance(input = {}) {
    if (closed) {
      return {
        ok: false,
        code: 'UNAVAILABLE',
        detail: 'fishMemory provider is closed',
        expired: [],
        scanned: 0,
      };
    }
    let firstRefusal = null;
    for (const handle of handles) {
      const result = handle.internal.maintenance.runSensitiveCardSweep(input);
      if (result && result.ok === true) return result;
      if (firstRefusal === null) firstRefusal = result;
      if (result?.code !== 'NOT_OWNER') return result;
    }
    return firstRefusal ?? {
      ok: false,
      code: 'NOT_OWNER',
      reason: 'not-bound',
      expired: [],
      scanned: 0,
    };
  }

  /**
   * FM-05 explicit host-callable safety entry (no timer is created anywhere):
   * it returns only counts/ids of TTL-due draft cards and never exposes card
   * text, so a host may call it when it has its own scheduling. Startup and
   * the gated low-frequency maintenance round remain the automatic paths.
   * Transfers in a non-terminal journal phase skip it (hash safety);
   * unknown/failed card service state fails closed (no write, ok:false).
   */
  function sweepExpiredSensitiveCards() {
    let out;
    if (transferPhaseBlocksSweep(repository)) {
      out = {
        ok: true,
        skipped: true,
        reason: 'transfer-frozen',
        expired: [],
        scanned: 0,
      };
      lastSensitiveCardSweep = out;
      return out;
    }
    try {
      const cards = writeService && writeService.sensitiveCards;
      if (!cards || typeof cards.sweepExpired !== 'function') {
        out = { ok: false, code: 'UNAVAILABLE', detail: 'sensitive card service is not configured', expired: [], scanned: 0 };
      } else {
        const value = cards.sweepExpired();
        out = value && typeof value === 'object'
          ? value
          : { ok: false, code: 'UNAVAILABLE', detail: 'sensitive card sweep returned no result', expired: [], scanned: 0 };
      }
    } catch (error) {
      out = {
        ok: false,
        code: 'UNAVAILABLE',
        detail: error && typeof error.message === 'string' ? error.message : String(error),
        expired: [],
        scanned: 0,
      };
    }
    lastSensitiveCardSweep = out;
    return out;
  }

  return {
    manifest,
    registerConsumer,
    runMaintenance,
    runIndexMaintenance,
    runEncounterMaintenance,
    runContradictionMaintenance,
    runSensitiveCardMaintenance,
    sweepExpiredSensitiveCards,
    associationService,
    encounterService,
    contradictionService,
    evidenceLifecycleService,
    inquiryService: writeService && writeService.inquiryService ? writeService.inquiryService : null,
    sharedPolicy,
    maintenanceScheduler,
    close,
    __debug,
  };
}

/**
 * FM-05 / transfer-freeze guard: a fish transfer journal in any non-terminal
 * phase (prepared/backed-up/staged/source-removed/activated) freezes the
 * canonical state. Sensitive-card sweep mutates aw_meta (card JSON + audit),
 * which would break the transfer snapshot content hash; skip it until the
 * journal reaches complete/rolled-back.
 */
function transferPhaseBlocksSweep(repository) {
  try {
    if (!repository || typeof repository.listMeta !== 'function') return false;
    const meta = repository.listMeta() ?? {};
    for (const [key, value] of Object.entries(meta)) {
      if (key !== 'transfer.current' && !key.startsWith('transfer.current.')) continue;
      try {
        const journal = JSON.parse(value);
        if (
          journal
          && typeof journal === 'object'
          && typeof journal.phase === 'string'
          && journal.phase !== 'complete'
          && journal.phase !== 'rolled-back'
        ) return true;
      } catch {
        return true; // unreadable journal: fail safe by skipping the sweep
      }
    }
    return false;
  } catch {
    return true; // cannot read transfer state: skip rather than risk a write
  }
}

/**
 * M15-08: resolve the provider-wide shared policy. `sharedPolicy` wins; a
 * raw `sharedReader` builds one (test seam for the future M0-06 API);
 * otherwise the default no-reader owner:desk-only fallback is used.
 */
function resolveProviderSharedPolicy(opts) {
  if (opts.sharedPolicy !== undefined && opts.sharedPolicy !== null) {
    if ((typeof opts.sharedPolicy !== 'object' && typeof opts.sharedPolicy !== 'function')
      || typeof opts.sharedPolicy.check !== 'function') {
      throw new TypeError('createAssocWeaveProvider: sharedPolicy must expose check()');
    }
    return opts.sharedPolicy;
  }
  if (opts.sharedReader !== undefined && opts.sharedReader !== null) {
    return createSharedPolicy({
      reader: opts.sharedReader,
      ...(opts.sharedTimeoutMs === undefined ? {} : { timeoutMs: opts.sharedTimeoutMs }),
      ...(opts.sharedClock === undefined ? {} : { clock: opts.sharedClock }),
    });
  }
  return createSharedPolicy();
}

/**
 * M15-10: does this store expose the repository surface createContradictionService
 * requires? Small Repository-shaped fakes without it still construct a
 * provider (those handles report UNAVAILABLE), exactly like the decay and
 * encounter capability checks above.
 */
function contradictionCapable(repository) {
  if (!repository || typeof repository !== 'object') return false;
  return [
    'executeOperation',
    'getContradiction',
    'updateContradiction',
    'insertContradiction',
    'getRecord',
    'updateRecord',
    'getQuestion',
    'getInterest',
    'updateInterest',
    'insertQuestion',
    'insertAudit',
    'findAudits',
  ].every((name) => typeof repository[name] === 'function');
}
