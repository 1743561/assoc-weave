/**
 * dsh-plugin-associative-memory — registers the associative-memory provider (provider id
 * `associative-memory-m1`, owner:desk local implementation) into the fish plugin's
 * public `fishMemory` Cordis service so it can be tested in a DSH profile and
 * used to collect real am_* data.
 *
 * Data lives in its own SQLite file (default ~/.dsh-associative-memory/associative-memory.sqlite;
 * override with config.dataDir/databasePath or env DSH_ASSOCIATIVE_MEMORY_DIR). It
 * never writes fish's real data or switches fish's memory.backend by itself:
 * backend selection still needs the owner's confirmation in fish settings.
 *
 * 2026-12-30: host bridge (agent/pre-step projection injection + assocmem_touch
 * DSH tool) and default per-owner telemetry live in ./src/plugin/host-bridge.mjs;
 * the provider is still only registered into fish's public service.
 */
import os from 'node:os';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { createAssociativeMemoryProvider, PROVIDER_ID, BACKEND_ID } from './src/provider/associative-memory-provider.mjs';
import { Repository } from './src/storage/repository.mjs';
import { installHostBridge } from './src/plugin/host-bridge.mjs';
import { installSettingsUiBridge } from './src/plugin/settings-ui-bridge.mjs';
import { createFishHostPolicy } from './src/plugin/fish-host-policy.mjs';

export const name = 'associative-memory-provider';

export function apply(ctx, config = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const dataDir = path.resolve(
    cfg.dataDir || process.env.DSH_ASSOCIATIVE_MEMORY_DIR || path.join(os.homedir(), '.dsh-associative-memory'),
  );
  mkdirSync(dataDir, { recursive: true });
  const databasePath = cfg.databasePath
    ? path.resolve(cfg.databasePath)
    : path.join(dataDir, 'associative-memory.sqlite');
  // FM-01: the fish 1.3.5 transfer coordinator treats source.backup as
  // mandatory and records its verified file path in the migration journal.
  // Without a provider-configured directory the packaged entry returned
  // UNAVAILABLE for every migration. Default to a directory under dataDir
  // (overridable via config.transferBackupDirectory).
  const transferBackupDirectory = path.resolve(
    typeof cfg.transferBackupDirectory === 'string' && cfg.transferBackupDirectory.length > 0
      ? cfg.transferBackupDirectory
      : path.join(dataDir, 'transfer-backups'),
  );

  let repository = null;
  let provider = null;
  let bridge = null;
  let disconnectProvider = null;
  let closePromise = null;

  /**
   * FM-09: the plugin entry created this Repository and handed it to the
   * provider. The provider deliberately does not close a caller-supplied
   * Repository, so unloading must (1) unregister and detach the host bridge,
   * (2) let pending deferred index catch-ups drain, then (3) close the
   * provider's handles and (4) close the Repository this entry opened.
   * Idempotent: every caller gets the same promise.
   */
  function closeProvider() {
    if (closePromise !== null) return closePromise;
    closePromise = (async () => {
      // Capture consumers before unregistering: a host implementation may
      // dispose handles from off(), but their pending index drain still has
      // to settle before the SQLite connection goes away.
      let consumers = [];
      try {
        consumers = typeof bridge?.listConsumers === 'function' ? bridge.listConsumers() : [];
      } catch {
        consumers = [];
      }
      try { disconnectProvider?.(); } catch { /* best effort */ }
      try { bridge?.close(); } catch { /* best effort */ }
      // Drain the per-handle deferred index scheduler BEFORE provider.close()
      // disposes the handle and before the entry closes the SQLite connection.
      for (const consumer of consumers) {
        try {
          const scheduler = consumer?.handle?.__debug?.()?.indexScheduler;
          if (scheduler && scheduler.pending === false && scheduler.scheduled === false) continue;
          await consumer?.handle?.internal?.index?.whenIdle?.();
        } catch { /* best effort */ }
      }
      try { provider?.close(); } catch { /* best effort */ }
      // The provider leaves caller-supplied repositories open: the entry owns
      // this connection and must close it itself.
      try { repository?.close(); } catch { /* best effort */ }
    })();
    return closePromise;
  }

  try {
    repository = new Repository(databasePath, {
      ...(typeof cfg.migrationsDir === 'string' && cfg.migrationsDir.length > 0
        ? { migrationsDir: path.resolve(cfg.migrationsDir) }
        : {}),
      ...(typeof cfg.now === 'function' ? { now: cfg.now } : {}),
    });
    provider = createAssociativeMemoryProvider({
      repository,
      dataPath: databasePath,
      namespaceStrictLegacy: true,
      subjectiveEncoding: cfg.subjectiveEncoding === true,
      semanticRecall: cfg.semanticRecall === true,
      shortTermMemory: cfg.shortTermMemory === true,
      shortTermLimits: cfg.shortTermLimits,
      personalityProfiles: cfg.personalityProfiles,
      ...(cfg.legacyIdentity === undefined ? {} : { legacyIdentity: cfg.legacyIdentity }),
      ...(typeof cfg.migrationsDir === 'string' && cfg.migrationsDir.length > 0
        ? { migrationsDir: path.resolve(cfg.migrationsDir) } : {}),
      ...(typeof cfg.now === 'function' ? { now: cfg.now } : {}),
      transferBackupDirectory,
      ...(cfg.telemetry === false ? { telemetry: null } : {}),
    });
    // FM-04: automatic projection is gated by a host-supplied per-turn policy
    // (the host's effective memory.prefetch switch + its audience verdict).
    // Without it installHostBridge fails closed and never injects; the existing
    // session binding / ingest hook still runs. Pass the policy through plugin
    // config when the host has these two readings available.
    // Explicit top-level readings (prefetchEnabled / audienceVerdict) are
    // always passed through and win over the default fish policy in
    // installHostBridge. In particular an explicit prefetch=false must never
    // be overwritten by the default fish config's prefetch=true.
    let hostPolicyOption = {
      ...(cfg.prefetchEnabled !== undefined ? { prefetchEnabled: cfg.prefetchEnabled } : {}),
      ...(typeof cfg.audienceVerdict === 'function' ? { audienceVerdict: cfg.audienceVerdict } : {}),
    };
    if (cfg.hostPolicy && typeof cfg.hostPolicy === 'object') {
      hostPolicyOption.hostPolicy = cfg.hostPolicy;
    }
    // FM-04: when the plugin config does not supply a policy, read fish's own
    // `memory.prefetch` and call fish's own `audienceVerdict` (read-only) as
    // the real host reading. Missing files/shared.js fail closed.
    if (
      !hostPolicyOption.hostPolicy
      && (typeof cfg.audienceVerdict !== 'function' || cfg.prefetchEnabled === undefined)
    ) {
      try {
        hostPolicyOption = {
          ...hostPolicyOption,
          hostPolicy: createFishHostPolicy({
            ctx,
            ...(typeof cfg.fishRoot === 'string' && cfg.fishRoot.length > 0
              ? { root: cfg.fishRoot }
              : {}),
          }),
        };
      } catch {
        // no policy => host bridge fails closed (never auto-injects)
      }
    }
    // Compatible Fish variants can use an explicitly mapped root. The
    // default root is accepted only when its seed matches the consumer, so a
    // different Fish can connect/read/write its own DB without accidentally
    // using this Fish's audience settings for automatic projection.
    if (typeof cfg.hostPolicyForConsumer === 'function') {
      hostPolicyOption.hostPolicyForConsumer = cfg.hostPolicyForConsumer;
    } else if (Array.isArray(cfg.fishRoots)) {
      const policies = new Map();
      for (const entry of cfg.fishRoots) {
        if (typeof entry?.id !== 'string' || typeof entry.ownerId !== 'string'
            || typeof entry.root !== 'string' || !entry.root) continue;
        const key = JSON.stringify([entry.id, entry.ownerId]);
        if (policies.has(key)) throw new Error('duplicate Fish root mapping');
        policies.set(key, createFishHostPolicy({ ctx, root: path.resolve(entry.root),
          consumerId: entry.id, ownerId: entry.ownerId }));
      }
      const fallback = hostPolicyOption.hostPolicy;
      hostPolicyOption.hostPolicyForConsumer = ({ id, ownerId }) =>
        policies.get(JSON.stringify([id, ownerId])) ?? fallback ?? null;
    }
    bridge = installHostBridge(ctx, provider, {
      ...hostPolicyOption, subjectiveEncoding: cfg.subjectiveEncoding === true, shortTermMemory: cfg.shortTermMemory === true,
    });
    // M2-04 native DSH settings.section: serve the existing owner settings/audit
    // page and its API on DSH's WebServer. No webServer (headless) → no route.
    try {
      installSettingsUiBridge(ctx, bridge, { logger: ctx.logger });
    } catch (error) {
      try { ctx.logger?.warn?.(`associative-memory settings UI bridge failed: ${String(error?.message || error)}`); } catch { /* ignore */ }
    }
  } catch (error) {
    // Startup failure after the Repository was opened: close everything that
    // was already created instead of leaking the connection, then rethrow.
    try { bridge?.close(); } catch { /* best effort */ }
    try { provider?.close(); } catch { /* best effort */ }
    try { repository?.close(); } catch { /* best effort */ }
    throw error;
  }

  try {
    if (typeof ctx.effect === 'function') ctx.effect(() => () => closeProvider());
  } catch { /* effect is best-effort; process exit still closes the process */ }

  let registered = false;
  try {
    ctx.inject(['fishMemory'], (scope) => {
      if (closePromise !== null) return;
      const directory = scope.get('fishMemory');
      if (!directory || directory.manifest?.protocol !== 'dsh.memory-integration') return;
      if (typeof directory.registerProvider !== 'function') return;
      const off = directory.registerProvider(provider);
      registered = true;
      let disconnected = false;
      disconnectProvider = () => {
        if (disconnected) return;
        disconnected = true;
        try { off?.(); } catch { /* ignore */ }
      };
      try {
        if (typeof scope.effect === 'function') scope.effect(() => () => disconnectProvider?.());
      } catch { /* ignore */ }
    });
  } catch (error) {
    try { ctx.logger?.warn?.(`associative-memory provider registration failed: ${String(error?.message || error)}`); } catch { /* ignore */ }
  }
  try {
    ctx.logger?.info?.(`associative-memory provider ready (${PROVIDER_ID}); dataDir=${dataDir}; database=${databasePath}; registered=${registered}`);
  } catch { /* ignore */ }
  return undefined;
}

export { PROVIDER_ID, BACKEND_ID };
