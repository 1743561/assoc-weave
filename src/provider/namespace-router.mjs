/**
 * Physical isolation between compatible Fish consumers. A namespace is the
 * pair (descriptor.id, descriptor.ownerId), NOT the session, cwd, work mode,
 * display name or an argument supplied by a model. Each namespace has its own
 * complete service graph/SQLite connection, including indexes, DNM, cards,
 * receipts, telemetry and transfer journals.
 *
 * The primary DB path remains backwards compatible. Its binding is persisted
 * outside am_* so an imported snapshot or canonical clear cannot change it.
 * Extra namespaces use sibling DB files (or :memory: for an in-memory host).
 * A legacy unbound production database requires explicit identity adoption.
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { Repository } from '../storage/repository.mjs';
import { validateDescriptor } from './session-gate.mjs';
import { DESCRIPTOR_FUNCTIONS, DESCRIPTOR_DATA_KEYS } from '../contract/contract-shape.mjs';

const BINDING_TABLE = 'associative_memory_consumer_binding';
const transientBindings = new WeakMap();
const SERVICE_OPTIONS = [
  'writeService', 'recallPort', 'recallService', 'associationService',
  'encounterService', 'curiosityDecay', 'contradictionService',
  'evidenceLifecycleService', 'indexer', 'maintenanceScheduler',
];

function identityKey(value) {
  if (typeof value?.id !== 'string' || !/^dsh-fish:.+/.test(value.id)
      || typeof value.ownerId !== 'string' || !value.ownerId.trim()) {
    throw new TypeError('Fish namespace requires descriptor.id and ownerId');
  }
  return JSON.stringify([value.id, value.ownerId]);
}

function rawConnection(repository) {
  return typeof repository.getRawConnection === 'function'
    ? repository.getRawConnection() : null;
}

function bindingStore(repository) {
  const db = rawConnection(repository);
  if (!db) {
    return {
      get: () => transientBindings.get(repository) ?? null,
      claim(key) {
        if (!transientBindings.has(repository)) transientBindings.set(repository, key);
        return transientBindings.get(repository);
      },
      hasLegacyData: () => false,
    };
  }
  db.exec(`CREATE TABLE IF NOT EXISTS ${BINDING_TABLE} (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    identity_key TEXT NOT NULL
  )`);
  const get = () => db.prepare(`SELECT identity_key FROM ${BINDING_TABLE} WHERE singleton = 1`)
    .get()?.identity_key ?? null;
  return {
    get,
    claim(key) {
      // INSERT OR IGNORE makes competing first claims atomic across processes.
      db.prepare(`INSERT OR IGNORE INTO ${BINDING_TABLE}(singleton, identity_key) VALUES(1, ?)`).run(key);
      return get();
    },
    hasLegacyData() {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'am\\_%' ESCAPE '\\'").all();
      for (const { name } of tables) {
        const quoted = '"' + name.replaceAll('"', '""') + '"';
        const sql = name === 'am_meta'
          ? `SELECT 1 FROM ${quoted} WHERE key NOT IN ('schema_version', 'policy_version') LIMIT 1`
          : `SELECT 1 FROM ${quoted} LIMIT 1`;
        if (db.prepare(sql).get()) return true;
      }
      return false;
    },
  };
}

function repositoryPath(repository, explicitPath) {
  if (typeof explicitPath === 'string') return explicitPath === ':memory:' ? null : path.resolve(explicitPath);
  const db = rawConnection(repository);
  const location = typeof db?.location === 'function' ? db.location() : null;
  return typeof location === 'string' && location.length > 0 ? path.resolve(location) : null;
}

function isolatedOptions(opts, digest, filename) {
  const next = { ...opts };
  // Injected store-bound services are only valid for the caller's original DB.
  // Never let a second namespace consult them, even a custom recall port.
  for (const field of SERVICE_OPTIONS) delete next[field];
  if (opts.indexer === null) next.indexer = null;
  if (opts.encounterService === null) next.encounterService = null;
  if (opts.telemetry && typeof opts.telemetry === 'object') delete next.telemetry;
  // Transports and shared readers are trusted host callbacks. The default
  // shared policy is separately constructed for each consumer namespace.
  for (const directory of ['backupDirectory', 'transferBackupDirectory']) {
    if (typeof opts[directory] === 'string') next[directory] = path.join(opts[directory], 'namespaces', digest);
  }
  delete next.repository;
  delete next.databasePath;
  delete next.dataPath;
  if (filename !== ':memory:') next.dataPath = filename;
  return next;
}

function stableDescriptor(descriptor) {
  // Keep callbacks live (some hosts replace them), but never let a mutable
  // descriptor change the identity after the DB was selected.
  const { id, ownerId } = descriptor;
  const stable = Object.fromEntries(DESCRIPTOR_DATA_KEYS.map((key) => [key, descriptor[key]]));
  for (const key of DESCRIPTOR_FUNCTIONS) {
    stable[key] = (...args) => {
      if (descriptor.id !== id || descriptor.ownerId !== ownerId) {
        throw new Error('Fish descriptor identity changed; reconnect with a new handle');
      }
      return descriptor[key](...args);
    };
  }
  return Object.freeze(stable);
}

export function createNamespacedProvider(options, makeCore) {
  const opts = options ?? {};
  let repository = opts.repository ?? null;
  const ownsPrimary = !repository;
  if (ownsPrimary) {
    if (typeof opts.databasePath !== 'string' || !opts.databasePath) {
      throw new TypeError('createAssociativeMemoryProvider requires options.repository or a non-empty options.databasePath');
    }
    repository = new Repository(opts.databasePath, { now: opts.now, migrationsDir: opts.migrationsDir });
  }
  let binding;
  let primary;
  let basePath;
  try {
    binding = bindingStore(repository);
    basePath = repositoryPath(repository, opts.databasePath);
    const explicitLegacy = opts.legacyIdentity === undefined ? null : identityKey(opts.legacyIdentity);
    if (explicitLegacy !== null && binding.claim(explicitLegacy) !== explicitLegacy) {
      throw new Error('Associative Memory database is already bound to a different consumer identity');
    }
    if ((opts.namespaceStrictLegacy ?? (ownsPrimary && basePath !== null)) === true
        && binding.get() === null && binding.hasLegacyData()) {
      throw new Error('Unbound legacy Associative Memory database: set legacyIdentity {id, ownerId} after verifying its owner; no data was assigned');
    }
    primary = makeCore({ ...opts, repository });
  } catch (error) {
    if (ownsPrimary) repository.close();
    throw error;
  }

  const partitions = new Map();
  const active = new Set();
  let closed = false;

  function getPartition(key) {
    const primaryKey = binding.claim(key);
    if (primaryKey === key) return { provider: primary, repository, own: ownsPrimary, key };
    if (partitions.has(key)) return partitions.get(key);
    const digest = createHash('sha256').update(key).digest('hex');
    const folder = basePath === null ? null : path.join(path.dirname(basePath), path.basename(basePath) + '.namespaces');
    if (folder !== null) mkdirSync(folder, { recursive: true, mode: 0o700 });
    const filename = folder === null ? ':memory:' : path.join(folder, digest + '.sqlite');
    const repo = new Repository(filename, { now: opts.now, migrationsDir: opts.migrationsDir });
    try {
      const store = bindingStore(repo);
      if (store.get() === null && store.hasLegacyData()) throw new Error('Unbound namespace database contains existing data');
      if (store.claim(key) !== key) throw new Error('Fish namespace database binding mismatch');
      const provider = makeCore({ ...isolatedOptions(opts, digest, filename), repository: repo });
      const partition = { provider, repository: repo, own: true, key };
      partitions.set(key, partition);
      return partition;
    } catch (error) {
      repo.close();
      throw error;
    }
  }

  function registerConsumer(descriptor) {
    if (closed) throw new Error('fishMemory provider is closed');
    validateDescriptor(descriptor);
    const key = identityKey(descriptor);
    const frozenIdentityDescriptor = stableDescriptor(descriptor);
    const partition = getPartition(key);
    const handle = partition.provider.registerConsumer(frozenIdentityDescriptor);
    const entry = { handle, descriptor: frozenIdentityDescriptor, partition };
    active.add(entry);
    const dispose = handle.dispose.bind(handle);
    handle.dispose = (...args) => {
      try { return dispose(...args); }
      finally { active.delete(entry); }
    };
    return handle;
  }

  // Provider-only maintenance helpers used by hosts, not the consumer ABI.
  // When there are multiple namespaces, never select the first matching
  // session arbitrarily: ID collisions are possible across Fish plugins.
  const methods = [
    'runMaintenance', 'runIndexMaintenance', 'runEncounterMaintenance',
    'runContradictionMaintenance', 'runSensitiveCardMaintenance',
  ];
  function routeMaintenance(method, input) {
    if (closed) return primary[method](input);
    const candidates = new Map();
    for (const entry of active) {
      if (input && typeof input === 'object' && typeof input.sessionId === 'string') {
        try { if (entry.descriptor.ownsSession(input.sessionId) !== true) continue; }
        catch { continue; }
      }
      candidates.set(entry.partition.key, entry.partition.provider);
    }
    if (candidates.size === 1) return [...candidates.values()][0][method](input);
    if (candidates.size === 0 && partitions.size === 0) return primary[method](input);
    return { ok: false, code: 'NOT_OWNER', reason: candidates.size > 1 ? 'ambiguous-fish-namespace' : 'not-bound' };
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const item of partitions.values()) {
      try { item.provider.close(); } catch { /* finish closing all namespaces */ }
      try { item.repository.close(); } catch { /* best effort */ }
    }
    try { primary.close(); } finally { if (ownsPrimary) repository.close(); }
    active.clear();
  }

  function __debug() {
    const base = primary.__debug();
    const snapshots = [base, ...[...partitions.values()].map((item) => item.provider.__debug())];
    const latest = [...active].at(-1);
    return {
      ...base,
      closed,
      ownsRepository: ownsPrimary,
      repositoryOpen: typeof repository.isOpen === 'boolean' ? repository.isOpen : null,
      registrations: snapshots.reduce((n, s) => n + s.registrations, 0),
      handles: snapshots.reduce((n, s) => n + s.handles, 0),
      disposedHandles: snapshots.reduce((n, s) => n + s.disposedHandles, 0),
      disposedRecallBridges: snapshots.reduce((n, s) => n + s.disposedRecallBridges, 0),
      recallBridges: snapshots.flatMap((s) => s.recallBridges),
      recall: latest ? latest.partition.provider.__debug().recall : null,
      namespaceCount: partitions.size + (closed ? 0 : Number(binding.get() !== null)),
    };
  }

  function sweepExpiredSensitiveCards() {
    const result = primary.sweepExpiredSensitiveCards();
    if (partitions.size === 0) return result;
    const results = [result, ...[...partitions.values()].map((item) => item.provider.sweepExpiredSensitiveCards())];
    return { ok: results.every((r) => r.ok === true), namespaces: results.length,
      scanned: results.reduce((n, r) => n + (r.scanned ?? 0), 0),
      expiredCount: results.reduce((n, r) => n + (r.expired?.length ?? 0), 0) };
  }

  return {
    ...primary,
    registerConsumer,
    ...Object.fromEntries(methods.map((method) => [method, (input = {}) => routeMaintenance(method, input)])),
    sweepExpiredSensitiveCards,
    close,
    __debug,
  };
}
