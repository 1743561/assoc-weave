/**
 * Isolated, in-memory fake of fish 1.3.5's `fishMemory` directory service.
 *
 * This is a test double only. It never imports the fish plugin entry points,
 * never looks up a real profile service and never reads/writes fish data.
 * The only real thing it uses is the contract module exported by
 * `@ssamurias/dsh-fish/memory`, loaded read-only through a file URL so its
 * own `compatibleProvider` / `providerId` judge the fake provider.
 *
 * Shape modelled (fish 1.3.5):
 *   service.manifest -> { protocol, version, consumer: 'dsh-fish' }
 *   service.registerProvider(provider) -> unregister
 *   service.list() -> provider summaries
 *   service.connect(providerId) -> provider.registerConsumer(descriptor) -> handle
 *
 * Owner confirmation is deliberately outside the descriptor: a provider can
 * only call `descriptor.requestConnection(...)` and receive a pending
 * request id. Only the test double's `confirmConnectionByOwner(requestId)`
 * flips `enabled`; `descriptor.setEnabled(...)` cannot make that change.
 */

import {
  HANDLE_METHODS,
  OWNER_DESK_CHANNEL,
  TRANSFER_METHODS,
} from './contract-shape.mjs';
import { loadAssociativeMemoryContract } from './fish-contract-loader.mjs';

/** Ledger rows used when a test does not inject its own. */
export const DEFAULT_FAKE_LEDGER_SESSIONS = Object.freeze([
  Object.freeze({ id: 'owner-desk-1', channelId: OWNER_DESK_CHANNEL }),
  Object.freeze({ id: 'group-g1', channelId: 'group:g1' }),
  Object.freeze({ id: 'private-p1', channelId: 'private:p1' }),
  Object.freeze({ id: 'session-s1', channelId: 'session:s1' }),
]);

function normalizeLedger(input) {
  const source = input === undefined ? DEFAULT_FAKE_LEDGER_SESSIONS : input;
  if (!Array.isArray(source)) {
    throw new TypeError('fake fishMemory sessions must be an array of {id, channelId}');
  }
  const seen = new Set();
  return source.map((row) => {
    if (!row || typeof row.id !== 'string' || row.id.length === 0) {
      throw new TypeError('fake fishMemory session needs a non-empty string id');
    }
    const channelId =
      typeof row.channelId === 'string' ? row.channelId : row.context?.channelId;
    if (typeof channelId !== 'string' || channelId.length === 0) {
      throw new TypeError(`fake fishMemory session ${row.id} needs a channelId`);
    }
    if (seen.has(row.id)) {
      throw new TypeError(`fake fishMemory session id ${row.id} is duplicated`);
    }
    seen.add(row.id);
    return Object.freeze({
      id: row.id,
      channelId,
      ...(typeof row.speakerId === 'string' ? { speakerId: row.speakerId } : {}),
    });
  });
}

function sessionIdOf(payload) {
  return (
    payload?.sessionId ??
    payload?.agent?.session?.header?.id ??
    payload?.agent?.session?.id ??
    payload?.session?.header?.id ??
    payload?.session?.id ??
    payload?.id ??
    ''
  );
}

function connectionStatus(connection, paused) {
  return {
    enabled: connection.enabled,
    connected: connection.open && connection.enabled && !paused,
  };
}

/**
 * @param {{
 *   loaded?: { path: string, url: string, module: Record<string, any> },
 *   env?: Record<string, string | undefined>,
 *   homedir?: string,
 *   ownerId?: string,
 *   fishVersion?: string,
 *   sessions?: Array<{ id: string, channelId?: string, context?: { channelId?: string }, speakerId?: string }>,
 *   paused?: boolean,
 * }} [options]
 * @returns {Promise<Record<string, any> | null>} null when no real contract module is found
 */
export async function createFakeAssociativeMemoryService(options = {}) {
  const loaded =
    options.loaded ??
    (await loadAssociativeMemoryContract({ env: options.env, homedir: options.homedir }));
  if (!loaded) return null;

  const contract = loaded.module;
  if (
    typeof contract.compatibleProvider !== 'function' ||
    typeof contract.providerId !== 'function'
  ) {
    throw new TypeError(
      'loaded fish memory contract does not export compatibleProvider/providerId',
    );
  }

  const ownerId = options.ownerId ?? 'm0-owner';
  const fishVersion = options.fishVersion ?? '1.3.5';
  const ledger = normalizeLedger(options.sessions);
  const ledgerById = new Map(ledger.map((row) => [row.id, row]));

  let paused = Boolean(options.paused);
  let requestSeq = 0;
  let duplicateAttempts = 0;
  let incompatibleAttempts = 0;
  let lastDisposeError = null;

  /** @type {Map<string, Record<string, any>>} */
  const providers = new Map();
  /** @type {Map<string, Record<string, any>>} */
  const connections = new Map();
  /** @type {Map<string, {requestId: string, providerId: string, enabled: boolean}>} */
  const pendingRequests = new Map();

  function sessionRows() {
    if (paused) return [];
    return ledger.map((row) =>
      Object.freeze({
        id: row.id,
        channelId: row.channelId,
        context: Object.freeze({
          channelId: row.channelId,
          ...(row.speakerId ? { speakerId: row.speakerId } : {}),
        }),
      }),
    );
  }

  function contextForSession(sessionId) {
    const row = ledgerById.get(sessionId);
    if (row) {
      return {
        channelId: row.channelId,
        ...(row.speakerId ? { speakerId: row.speakerId } : {}),
      };
    }
    return { channelId: `session:${String(sessionId ?? '')}` };
  }

  function makeConnection(providerId, provider) {
    /** @type {Record<string, any>} */
    const connection = {
      providerId,
      provider,
      open: true,
      enabled: false,
      descriptor: null,
      handle: null,
    };

    const descriptor = {
      protocol: contract.MEMORY_PROTOCOL,
      versionRange: contract.MEMORY_VERSION,
      id: `dsh-fish:${ownerId}`,
      label: 'dsh-fish',
      version: fishVersion,
      ownerId,
      requires: [...contract.MEMORY_CAPABILITIES],

      isEnabled: () => connection.open && connection.enabled,
      isPaused: () => paused,

      /**
       * Mirror fish 1.3.5: only confirm an already-effective state. It can
       * never create a connection or revoke the current one; the change
       * must go through requestConnection + owner confirmation.
       */
      setEnabled(value) {
        if (typeof value !== 'boolean') {
          return Promise.reject(new Error('memory enabled state must be boolean'));
        }
        if (!connection.open) {
          return Promise.reject(new Error('memory provider connection is not open'));
        }
        if (value === connection.enabled) {
          return Promise.resolve(connectionStatus(connection, paused));
        }
        return Promise.reject(
          new Error(
            'changing memory enabled state requires owner confirmation via requestConnection',
          ),
        );
      },

      ownsSession: (sessionId) => ledgerById.has(sessionId),
      sessions: () => sessionRows(),

      /**
       * Only registers a pending request. Returning the id is not consent:
       * `enabled` stays unchanged until the owner-side test helper confirms.
       */
      requestConnection(request = {}) {
        if (!connection.open) {
          return { ok: false, error: 'provider connection is not open' };
        }
        const enabled = request?.enabled;
        if (typeof enabled !== 'boolean') {
          return { ok: false, error: 'enabled must be boolean' };
        }
        if (enabled && connection.enabled && !paused) {
          return {
            ok: true,
            pending: false,
            status: connectionStatus(connection, paused),
          };
        }
        if (!enabled && !connection.enabled) {
          return { ok: false, error: 'only the current backend can request disconnect' };
        }
        for (const existing of pendingRequests.values()) {
          if (existing.providerId === providerId && existing.enabled === enabled) {
            return { ok: true, pending: true, requestId: existing.requestId };
          }
        }
        const requestId = `m0-owner-request-${++requestSeq}`;
        pendingRequests.set(requestId, { requestId, providerId, enabled });
        return { ok: true, pending: true, requestId };
      },

      transferStatus: () => null,
      sessionContext: (sessionId) => contextForSession(sessionId),
      contextForStep: (payload) => contextForSession(sessionIdOf(payload)),
      beforeMemoryStep: (payload) => contextForSession(sessionIdOf(payload)),
      sanitizeMemory: (text) => String(text ?? ''),
      acceptHuman: (message, sessionId = '') =>
        Boolean(message?.role === 'user' && ledgerById.has(sessionId)),
    };

    connection.descriptor = descriptor;
    return connection;
  }

  function registerProvider(provider) {
    if (!contract.compatibleProvider(provider)) {
      incompatibleAttempts += 1;
      // Like fish 1.3.5's attach(), an incompatible provider is simply not
      // remembered; the returned disposer is harmless.
      return () => {};
    }
    const id = contract.providerId(provider.manifest);
    if (providers.has(id)) {
      duplicateAttempts += 1;
      const error = new Error(`fishMemory provider id "${id}" is already registered`);
      error.code = 'DUPLICATE_PROVIDER_ID';
      throw error;
    }
    providers.set(id, provider);

    let unregistered = false;
    return function unregister() {
      if (unregistered) return;
      unregistered = true;

      const connection = connections.get(id);
      if (connection) {
        connection.open = false;
        connection.enabled = false;
        if (connection.handle && typeof connection.handle.dispose === 'function') {
          try {
            connection.handle.dispose();
          } catch (error) {
            lastDisposeError = String(error?.message ?? error);
          }
        }
        connections.delete(id);
      }
      for (const [requestId, pending] of pendingRequests) {
        if (pending.providerId === id) pendingRequests.delete(requestId);
      }
      providers.delete(id);
    };
  }

  function connect(providerId) {
    const provider = providers.get(providerId);
    if (!provider) {
      throw new Error(`fishMemory provider "${providerId}" is not registered`);
    }
    const existing = connections.get(providerId);
    if (existing?.open) return existing.handle;

    const connection = makeConnection(providerId, provider);
    connections.set(providerId, connection);
    let handle = null;
    try {
      handle = provider.registerConsumer(connection.descriptor);
      if (!handle || (typeof handle !== 'object' && typeof handle !== 'function')) {
        throw new TypeError('fishMemory provider registerConsumer() did not return a handle');
      }
      const missing = [];
      for (const name of HANDLE_METHODS) {
        if (typeof handle[name] !== 'function') missing.push(`handle.${name}`);
      }
      if (handle.transfer && typeof handle.transfer === 'object') {
        for (const name of TRANSFER_METHODS) {
          if (typeof handle.transfer[name] !== 'function') {
            missing.push(`handle.transfer.${name}`);
          }
        }
      } else {
        missing.push('handle.transfer');
      }
      if (missing.length > 0) {
        throw new Error(
          `fishMemory provider manifest does not match its full memory interface: ${missing.join(', ')}`,
        );
      }
      // fish 1.3.5 does not inspect handle.manifest here, so neither do we.
    } catch (error) {
      connection.open = false;
      connection.enabled = false;
      connections.delete(providerId);
      if (handle && typeof handle.dispose === 'function') {
        try {
          handle.dispose();
        } catch {
          // Preserve the original registration failure.
        }
      }
      throw error;
    }
    connection.handle = handle;
    return handle;
  }

  function list() {
    return [...providers.entries()].map(([id, provider]) => {
      const connection = connections.get(id);
      let connected = false;
      if (connection?.handle) {
        try {
          connected = Boolean(connection.handle.status()?.connected);
        } catch {
          connected = false;
        }
      }
      return {
        id,
        provider: provider.manifest.provider ?? null,
        label: provider.manifest.label ?? id,
        compatible: true,
        connected: Boolean(connection?.open) && connected,
        tools: Array.isArray(provider.manifest.tools) ? [...provider.manifest.tools] : [],
      };
    });
  }

  /**
   * Test-only stand-in for the fish settings page confirmation. There is no
   * equivalent function on a descriptor and no real UI is involved.
   */
  function confirmConnectionByOwner(requestId) {
    const pending = pendingRequests.get(requestId);
    if (!pending) return { ok: false, code: 'UNKNOWN_REQUEST' };
    pendingRequests.delete(requestId);

    const connection = connections.get(pending.providerId);
    if (!connection?.open) return { ok: false, code: 'UNKNOWN_REQUEST' };

    if (pending.enabled) {
      for (const other of connections.values()) other.enabled = false;
      connection.enabled = true;
    } else {
      connection.enabled = false;
    }
    return {
      ok: true,
      requestId,
      providerId: pending.providerId,
      enabled: connection.enabled,
    };
  }

  function pendingRequestsSnapshot() {
    return [...pendingRequests.values()].map((row) => ({ ...row }));
  }

  function setPaused(value) {
    paused = Boolean(value);
    return paused;
  }

  function descriptorFor(providerId) {
    return connections.get(providerId)?.descriptor ?? null;
  }

  function __debug() {
    return {
      fake: true,
      contractPath: loaded.path,
      contractUrl: loaded.url,
      paused,
      providerIds: [...providers.keys()],
      connections: [...connections.values()].map((connection) => ({
        providerId: connection.providerId,
        open: connection.open,
        enabled: connection.enabled,
      })),
      pendingRequests: pendingRequestsSnapshot(),
      ledger: ledger.map((row) => ({ ...row })),
      duplicateAttempts,
      incompatibleAttempts,
      lastDisposeError,
    };
  }

  return {
    manifest: Object.freeze({
      protocol: contract.MEMORY_PROTOCOL,
      version: contract.MEMORY_VERSION,
      consumer: 'dsh-fish',
    }),
    registerProvider,
    list,
    connect,
    confirmConnectionByOwner,
    descriptorFor,
    pendingRequests: pendingRequestsSnapshot,
    setPaused,
    __debug,
  };
}
