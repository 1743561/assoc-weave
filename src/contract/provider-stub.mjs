/**
 * M0 fishMemory provider stub.
 *
 * This is deliberately not a real provider: there is no database, no real
 * session ledger and no real fish API. It only has the shape fish 1.3.5
 * checks, and it makes the one authorization rule the probe can prove
 * fail-closed: only `owner:desk` channel bindings can ever serve reads or
 * accept writes. Group, private, unknown and session channels stay blocked.
 *
 * `recall`/`read`/`write`/`update`/`project`/`ingest`/`consolidate` results
 * are minimal placeholders. Fish 1.3.5 only checks that those methods exist
 * (write/update/consolidate have no input signature or call site to observe).
 */

import {
  CAPABILITIES_SNAPSHOT,
  DESCRIPTOR_DATA_KEYS,
  DESCRIPTOR_FUNCTIONS,
  HANDLE_METHODS,
  MEMORY_PROTOCOL_SNAPSHOT,
  MEMORY_VERSION_SNAPSHOT,
  OWNER_DESK_CHANNEL,
  TRANSFER_METHODS,
} from './contract-shape.mjs';

export const STUB_PROVIDER_ID = 'associative-memory-m0';
export const STUB_BACKEND_ID = 'associative-memory-m0';

/**
 * Provider manifest: provider/backend are both `associative-memory-m0` (neither is
 * `native` or `fish`), capabilities are the 12-item snapshot and `tools` is
 * an empty proposal because this stub registers no tools.
 */
export const STUB_MANIFEST = Object.freeze({
  protocol: MEMORY_PROTOCOL_SNAPSHOT,
  version: MEMORY_VERSION_SNAPSHOT,
  provider: STUB_PROVIDER_ID,
  backend: STUB_BACKEND_ID,
  label: 'associative-memory-m0 contract stub',
  capabilities: CAPABILITIES_SNAPSHOT,
  tools: Object.freeze([]),
});

/** @param {unknown} channelId */
export function isOwnerDeskChannel(channelId) {
  return channelId === OWNER_DESK_CHANNEL;
}

/**
 * Minimal descriptor check. The fake fish service sends exactly the
 * descriptor fish 1.3.5 sends; this only guards against an accidental
 * partial fixture (missing/wrong protocol, wrong version range, missing
 * required function).
 *
 * @param {Record<string, any>} descriptor
 * @returns {Record<string, any>}
 */
export function assertDescriptorShape(descriptor) {
  if (!descriptor || typeof descriptor !== 'object') {
    throw new TypeError('fishMemory descriptor must be an object');
  }

  const missing = [];
  for (const key of DESCRIPTOR_DATA_KEYS) {
    if (!Object.hasOwn(descriptor, key)) missing.push(key);
  }
  for (const key of DESCRIPTOR_FUNCTIONS) {
    if (typeof descriptor[key] !== 'function') missing.push(key);
  }
  if (missing.length > 0) {
    throw new TypeError(`fishMemory descriptor is missing required fields: ${missing.join(', ')}`);
  }
  if (descriptor.protocol !== MEMORY_PROTOCOL_SNAPSHOT) {
    throw new TypeError(`fishMemory descriptor protocol must be ${MEMORY_PROTOCOL_SNAPSHOT}`);
  }
  if (descriptor.versionRange !== MEMORY_VERSION_SNAPSHOT) {
    throw new TypeError('fishMemory descriptor versionRange must be 1');
  }
  if (typeof descriptor.id !== 'string' || !/^dsh-fish:.+/.test(descriptor.id)) {
    throw new TypeError('fishMemory descriptor id must look like dsh-fish:<ownerId>');
  }
  if (typeof descriptor.ownerId !== 'string' || descriptor.ownerId.length === 0) {
    throw new TypeError('fishMemory descriptor ownerId must be a non-empty string');
  }
  if (typeof descriptor.label !== 'string') {
    throw new TypeError('fishMemory descriptor label must be a string');
  }
  if (typeof descriptor.version !== 'string' && typeof descriptor.version !== 'number') {
    throw new TypeError('fishMemory descriptor version must be a string or number');
  }
  if (!Array.isArray(descriptor.requires)) {
    throw new TypeError('fishMemory descriptor requires must be an array');
  }
  return descriptor;
}

function noteError(state, where, error) {
  state.lastError = `${where}: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * Look up the fish-ledger owner and channel for a session. `sessions()` is
 * the authoritative list; a row may expose channelId directly or through
 * its real 1.3.5 shape `{id, context:{channelId}}`.
 */
function ledgerEntry(descriptor, sessionId) {
  let owned;
  try {
    owned = Boolean(descriptor.ownsSession(sessionId));
  } catch {
    return { ok: false, reason: 'owns-session-threw' };
  }
  if (!owned) return { ok: false, reason: 'session-not-owned' };

  let sessions;
  try {
    sessions = descriptor.sessions();
  } catch {
    return { ok: false, reason: 'sessions-threw' };
  }
  if (!Array.isArray(sessions)) return { ok: false, reason: 'sessions-not-array' };
  const row = sessions.find((entry) => entry && entry.id === sessionId);
  if (!row) return { ok: false, reason: 'session-not-in-sessions' };
  const channelId =
    typeof row.channelId === 'string'
      ? row.channelId
      : typeof row.context?.channelId === 'string'
        ? row.context.channelId
        : null;
  return { ok: true, channelId };
}

function descriptorEnabled(descriptor) {
  try {
    return Boolean(descriptor.isEnabled());
  } catch {
    return false;
  }
}

function descriptorPaused(descriptor) {
  try {
    return Boolean(descriptor.isPaused());
  } catch {
    return true;
  }
}

/**
 * Runtime re-check for reads/writes: bound, still owned, still in the ledger,
 * still owner:desk, enabled and not paused. Any unexpected descriptor error
 * fails closed.
 */
function sessionAccess(state, sessionId, context) {
  if (state.disposed) return { allowed: false, reason: 'disposed' };
  if (!descriptorEnabled(state.descriptor)) return { allowed: false, reason: 'disabled' };
  if (descriptorPaused(state.descriptor)) return { allowed: false, reason: 'paused' };

  const bound = state.bound.get(sessionId);
  if (!bound || !isOwnerDeskChannel(bound.channelId)) {
    return { allowed: false, reason: 'not-bound' };
  }

  const ledger = ledgerEntry(state.descriptor, sessionId);
  if (!ledger.ok) return { allowed: false, reason: ledger.reason };
  if (ledger.channelId === null) return { allowed: false, reason: 'ledger-channel-missing' };
  if (!isOwnerDeskChannel(ledger.channelId)) {
    return { allowed: false, reason: 'ledger-channel-not-owner-desk' };
  }
  if (ledger.channelId !== bound.channelId) {
    return { allowed: false, reason: 'bound-ledger-channel-mismatch' };
  }

  if (context && typeof context === 'object' && context.channelId !== undefined) {
    if (!isOwnerDeskChannel(context.channelId)) {
      return { allowed: false, reason: 'context-channel-not-owner-desk' };
    }
    if (context.channelId !== ledger.channelId) {
      return { allowed: false, reason: 'context-ledger-channel-mismatch' };
    }
  }

  return { allowed: true, channelId: bound.channelId };
}

/**
 * Binding eligibility. Binding itself is allowed before owner confirmation
 * (it only marks the session as eligible); reads/writes additionally require
 * `isEnabled()`. A failed bind removes any previous binding for that session.
 */
function bindingEligibility(state, sessionId, context) {
  if (state.disposed) return { ok: false, reason: 'disposed' };
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    return { ok: false, reason: 'invalid-session-id' };
  }
  if (descriptorPaused(state.descriptor)) return { ok: false, reason: 'paused' };

  const ctx = context && typeof context === 'object' ? context : {};
  if (!isOwnerDeskChannel(ctx.channelId)) {
    return { ok: false, reason: 'channel-not-owner-desk' };
  }

  const ledger = ledgerEntry(state.descriptor, sessionId);
  if (!ledger.ok) return { ok: false, reason: ledger.reason };
  if (ledger.channelId === null) return { ok: false, reason: 'ledger-channel-missing' };
  if (!isOwnerDeskChannel(ledger.channelId)) {
    return { ok: false, reason: 'ledger-channel-not-owner-desk' };
  }
  if (ledger.channelId !== ctx.channelId) {
    return { ok: false, reason: 'channel-ledger-channel-mismatch' };
  }

  return { ok: true };
}

function buildHandle(state, recallHits) {
  const noOwner = { ok: false, code: 'NOT_OWNER' };

  function mutate(args) {
    const verdict = sessionAccess(state, args?.sessionId, args?.context);
    if (!verdict.allowed) return { ...noOwner, reason: verdict.reason };
    return { ok: true };
  }

  return {
    status() {
      if (state.disposed) {
        return state.lastError ? { connected: false, lastError: state.lastError } : { connected: false };
      }
      let connected = false;
      try {
        connected = Boolean(state.descriptor.isEnabled()) && !state.descriptor.isPaused();
      } catch (error) {
        noteError(state, 'status', error);
      }
      return state.lastError ? { connected, lastError: state.lastError } : { connected };
    },

    bindSession(sessionId, context) {
      const verdict = bindingEligibility(state, sessionId, context);
      const ctx = context && typeof context === 'object' ? context : {};
      if (!verdict.ok) {
        state.bound.delete(sessionId);
        state.blocked.set(sessionId, {
          sessionId,
          channelId: typeof ctx.channelId === 'string' ? ctx.channelId : null,
          reason: verdict.reason,
        });
        return { ...noOwner, bound: false, reason: verdict.reason };
      }
      state.blocked.delete(sessionId);
      state.bound.set(sessionId, {
        sessionId,
        channelId: ctx.channelId,
        hasProjection: Object.hasOwn(ctx, 'projection'),
        projection: Object.hasOwn(ctx, 'projection') ? (ctx.projection ?? null) : null,
        speakerId: typeof ctx.speakerId === 'string' ? ctx.speakerId : null,
      });
      return { ok: true, bound: true, sessionId, channelId: ctx.channelId };
    },

    releaseSession(sessionId) {
      const wasBound = state.bound.delete(sessionId);
      state.blocked.delete(sessionId);
      if (wasBound) state.released.push(sessionId);
      return { released: wasBound };
    },

    recall(args = {}) {
      const verdict = sessionAccess(state, args?.sessionId, args?.context);
      if (!verdict.allowed) {
        return { hits: [], files: [], errors: [noOwner.code], ok: false };
      }
      const topK =
        Number.isInteger(args?.topK) && args.topK >= 0 ? args.topK : recallHits.length;
      return { hits: recallHits.slice(0, topK), files: [], errors: [], ok: true };
    },

    read(args = {}) {
      const verdict = sessionAccess(state, args?.sessionId, args?.context);
      if (!verdict.allowed || typeof args?.id !== 'string' || args.id.length === 0) return null;
      return { ref: { id: args.id }, body: '', title: '' };
    },

    write(args = {}) {
      return mutate(args);
    },

    update(args = {}) {
      return mutate(args);
    },

    project(args = {}) {
      return mutate(args);
    },

    ingest(args = {}) {
      return mutate(args);
    },

    consolidate(args = {}) {
      return mutate(args);
    },

    transfer: Object.freeze({
      async freeze() {
        return { ok: true, stub: true };
      },
      async exportSnapshot() {
        return {
          schema: 'dsh.memory-snapshot',
          version: 1,
          ownerId: state.descriptor.ownerId,
          entries: [],
          assets: [],
          extensions: {},
        };
      },
      async backup(snapshot, transactionId) {
        return { ok: true, stub: true, transactionId: transactionId ?? null };
      },
      async stage(snapshot, transactionId) {
        return { ok: true, stub: true, transactionId: transactionId ?? null };
      },
      async removeSource(snapshot, transactionId) {
        return { ok: true, stub: true, transactionId: transactionId ?? null };
      },
      async activate(transactionId) {
        return { ok: true, stub: true, transactionId: transactionId ?? null };
      },
    }),

    dispose() {
      if (state.disposed) return;
      state.disposed = true;
      state.disposeCount += 1;
      state.bound.clear();
      state.blocked.clear();
      state.lastError = null;
    },
  };
}

/**
 * @param {{ manifest?: Record<string, any>, recallHits?: Array<Record<string, any>> }} [options]
 */
export function createProviderStub(options = {}) {
  const manifest = options.manifest ?? STUB_MANIFEST;
  const recallHits = Array.isArray(options.recallHits) ? [...options.recallHits] : [];
  let active = null;
  let registrations = 0;

  function registerConsumer(descriptor) {
    assertDescriptorShape(descriptor);
    registrations += 1;
    active = {
      descriptor,
      disposed: false,
      disposeCount: 0,
      bound: new Map(),
      blocked: new Map(),
      released: [],
      lastError: null,
    };
    return buildHandle(active, recallHits);
  }

  function __debug() {
    const state = active;
    if (!state) {
      return {
        registered: false,
        registrations,
        disposed: false,
        disposeCount: 0,
        bound: [],
        blocked: [],
        released: [],
        lastError: null,
      };
    }
    return {
      registered: true,
      registrations,
      disposed: state.disposed,
      disposeCount: state.disposeCount,
      enabled: descriptorEnabled(state.descriptor),
      paused: descriptorPaused(state.descriptor),
      bound: [...state.bound.values()].map((row) => ({ ...row })),
      blocked: [...state.blocked.values()].map((row) => ({ ...row })),
      released: [...state.released],
      lastError: state.lastError,
    };
  }

  return { manifest, registerConsumer, __debug };
}

export { HANDLE_METHODS, TRANSFER_METHODS };
