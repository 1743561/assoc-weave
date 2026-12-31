/**
 * M1-03 — Session / Channel Gate.
 *
 * The fish ledger is the only authority for session ownership and channel
 * scope. This gate never looks at cwd, preset, mode, rpcId or any other
 * caller-supplied hint: those fields are simply not read.
 *
 * The only enabled channel is the literal `owner:desk`. Every other channel
 * (`group:*`, `private:*`, `session:*`, other `owner:*`) fails closed with
 * code `NOT_OWNER`.
 *
 * Runtime rule (checked by authorize() on every read and write):
 *   - gate not disposed, descriptor.isEnabled() truthy, descriptor.isPaused() false
 *   - session has a successful binding in this handle
 *   - descriptor.ownsSession(sessionId) is true
 *   - descriptor.sessions() contains the session with a channelId
 *   - the ledger channel is owner:desk and equals the bound channel
 *   - context.channelId, when supplied, is owner:desk and equals the ledger
 *
 * Binding itself is allowed before the owner confirms the connection (the
 * descriptor's isEnabled() may still be false); reads/writes re-check it.
 *
 * M15-08 shared-state seam: every bind and every authorize also calls the
 * injected shared policy (src/services/shared-policy.mjs). Without a reader
 * that is the owner:desk-only fallback (`sharedKnown:false`); DEC-08 and
 * M0-06 are still pending, so this gate never claims shared access is allowed.
 * With a reader, bind records the generation it saw and every later
 * authorize asks again with `expectedGeneration`; a changed generation,
 * shared=true, revocation, a throw/timeout or an incomplete reader result
 * fails closed. Shared checks are never derived from cwd / preset / mode.
 */

import { OWNER_DESK_CHANNEL } from '../contract/contract-shape.mjs';
import { assertDescriptorShape } from '../contract/provider-stub.mjs';
import { createSharedPolicy } from '../services/shared-policy.mjs';

export const OWNER_DESK = OWNER_DESK_CHANNEL;
export const SESSION_GATE_CODE = Object.freeze({ NOT_OWNER: 'NOT_OWNER' });

/**
 * Validate the fish 1.4.7 descriptor against the frozen contract snapshot.
 * Reuses provider-stub's shape check (kept separate from the stub itself).
 *
 * @param {Record<string, any>} descriptor
 * @returns {Record<string, any>}
 */
export function validateDescriptor(descriptor) {
  assertDescriptorShape(descriptor);
  return descriptor;
}

/**
 * Read the fish ledger row for one session. The real 1.4.7 ledger row is
 * `{id, context:{channelId}}`; the test double also exposes a top-level
 * channelId. Both are accepted, nothing else is inferred.
 */
function ledgerEntry(descriptor, sessionId) {
  let owned;
  try {
    owned = descriptor.ownsSession(sessionId) === true;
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

  if (typeof row.channelId === 'string' && typeof row.context?.channelId === 'string'
      && row.channelId !== row.context.channelId) {
    return { ok: false, reason: 'conflicting-ledger-channel' };
  }
  const channelId =
    typeof row.channelId === 'string'
      ? row.channelId
      : typeof row.context?.channelId === 'string'
        ? row.context.channelId
        : null;
  return { ok: true, channelId };
}

/**
 * @param {Record<string, any>} descriptor a validated fish descriptor
 * @param {{
 *   sharedPolicy?: object,
 *   sharedReader?: Function | { read: Function },
 *   sharedTimeoutMs?: number,
 *   sharedClock?: () => number,
 * }} [options]
 */
export function createSessionGate(descriptor, options = {}) {
  validateDescriptor(descriptor);
  const sharedPolicy = resolveSharedPolicy(options);

  /** @type {Map<string, {sessionId: string, channelId: string, hasProjection: boolean, projection: any, speakerId: string | null}>} */
  const bound = new Map();
  const blocked = new Map();
  const released = [];
  /** Last shared-policy verdict per session (diagnostic; not an authorization cache). */
  const sharedStates = new Map();
  const state = { disposed: false };

  /**
   * Re-read the shared policy for this call. The verdict is recorded for
   * diagnostics only; it is never consulted as a cached allow.
   */
  function checkShared(sessionId, channelId, expectedGeneration, phase) {
    let verdict;
    try {
      verdict = sharedPolicy.check({
        sessionId,
        channelId,
        ...(typeof descriptor.ownerId === 'string' ? { ownerId: descriptor.ownerId } : {}),
        descriptorId: descriptor.id,
        ...(expectedGeneration === undefined ? {} : { expectedGeneration }),
      });
    } catch {
      verdict = null;
    }
    const allowed = verdict?.allowed === true;
    const reason = typeof verdict?.reason === 'string'
      ? verdict.reason
      : (allowed ? 'shared-allowed' : 'shared-policy-error');
    const evidence = verdict?.evidence && typeof verdict.evidence === 'object'
      ? { ...verdict.evidence }
      : {};
    const result = { allowed, reason, evidence };
    sharedStates.set(sessionId, { ...result, evidence: { ...evidence }, channelId, phase });
    return result;
  }

  function isEnabled() {
    try {
      return Boolean(descriptor.isEnabled());
    } catch {
      return false;
    }
  }

  function isPaused() {
    try {
      return Boolean(descriptor.isPaused());
    } catch {
      // An unreadable pause state is treated as paused: fail closed.
      return true;
    }
  }

  function eligibility(sessionId, context) {
    if (state.disposed) return { ok: false, reason: 'disposed' };
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, reason: 'invalid-session-id' };
    }
    if (isPaused()) return { ok: false, reason: 'paused' };

    const ctx = context && typeof context === 'object' ? context : {};
    // The caller's channel must already be owner:desk; never derive it from
    // cwd / preset / mode or any other field.
    if (ctx.channelId !== OWNER_DESK) return { ok: false, reason: 'channel-not-owner-desk' };

    const ledger = ledgerEntry(descriptor, sessionId);
    if (!ledger.ok) return { ok: false, reason: ledger.reason };
    if (ledger.channelId === null) return { ok: false, reason: 'ledger-channel-missing' };
    if (ledger.channelId !== OWNER_DESK) {
      return { ok: false, reason: 'ledger-channel-not-owner-desk' };
    }
    if (ledger.channelId !== ctx.channelId) {
      return { ok: false, reason: 'channel-ledger-channel-mismatch' };
    }
    const shared = checkShared(sessionId, ledger.channelId, undefined, 'bind');
    if (!shared.allowed) return { ok: false, reason: shared.reason };
    return { ok: true, shared };
  }

  /** Re-check every runtime condition before a read or write. */
  function authorize(sessionId, context) {
    if (state.disposed) return { allowed: false, reason: 'disposed' };
    if (!isEnabled()) return { allowed: false, reason: 'disabled' };
    if (isPaused()) return { allowed: false, reason: 'paused' };

    const binding = bound.get(sessionId);
    if (!binding || binding.channelId !== OWNER_DESK) {
      return { allowed: false, reason: 'not-bound' };
    }

    const ledger = ledgerEntry(descriptor, sessionId);
    if (!ledger.ok) return { allowed: false, reason: ledger.reason };
    if (ledger.channelId === null) return { allowed: false, reason: 'ledger-channel-missing' };
    if (ledger.channelId !== OWNER_DESK) {
      return { allowed: false, reason: 'ledger-channel-not-owner-desk' };
    }
    if (ledger.channelId !== binding.channelId) {
      return { allowed: false, reason: 'bound-ledger-channel-mismatch' };
    }

    if (context && typeof context === 'object' && context.channelId !== undefined) {
      if (context.channelId !== OWNER_DESK) {
        return { allowed: false, reason: 'context-channel-not-owner-desk' };
      }
      if (context.channelId !== ledger.channelId) {
        return { allowed: false, reason: 'context-ledger-channel-mismatch' };
      }
    }

    // Re-read every time. Bind stored the generation it accepted;
    // a different generation means this binding is stale (fail closed).
    const shared = checkShared(
      sessionId,
      ledger.channelId,
      binding.sharedGeneration ?? undefined,
      'authorize',
    );
    if (!shared.allowed) return { allowed: false, reason: shared.reason };
    binding.sharedKnown = shared.evidence.sharedKnown === true;
    binding.sharedReason = shared.reason;

    return { allowed: true, channelId: binding.channelId };
  }

  function bind(sessionId, context) {
    const verdict = eligibility(sessionId, context);
    const ctx = context && typeof context === 'object' ? context : {};
    if (!verdict.ok) {
      bound.delete(sessionId);
      blocked.set(sessionId, {
        sessionId,
        channelId: typeof ctx.channelId === 'string' ? ctx.channelId : null,
        reason: verdict.reason,
      });
      return {
        ok: false,
        code: SESSION_GATE_CODE.NOT_OWNER,
        bound: false,
        reason: verdict.reason,
      };
    }

    blocked.delete(sessionId);
    const hasProjection = Object.hasOwn(ctx, 'projection');
    const shared = verdict.shared;
    bound.set(sessionId, {
      sessionId,
      channelId: ctx.channelId,
      // fish 1.4.7 may call bindSession with channelId only; projection is
      // optional and is stored untouched when present.
      hasProjection,
      projection: hasProjection ? (ctx.projection ?? null) : null,
      speakerId: typeof ctx.speakerId === 'string' ? ctx.speakerId : null,
      // M15-08: evidence from the bind-time shared check. `null` generation
      // means the no-reader owner:desk-only fallback (sharedKnown:false).
      sharedKnown: shared?.evidence?.sharedKnown === true,
      sharedReason: shared?.reason ?? null,
      sharedGeneration: shared?.evidence?.generation ?? null,
    });
    return { ok: true, bound: true, sessionId, channelId: ctx.channelId };
  }

  function release(sessionId) {
    const wasBound = bound.delete(sessionId);
    blocked.delete(sessionId);
    sharedStates.delete(sessionId);
    if (wasBound) released.push(sessionId);
    return { released: wasBound };
  }

  function dispose() {
    if (state.disposed) return;
    state.disposed = true;
    bound.clear();
    blocked.clear();
    sharedStates.clear();
  }

  /** Copy of the binding record (or null). */
  function getBinding(sessionId) {
    const row = bound.get(sessionId);
    return row ? { ...row } : null;
  }

  function isDisposed() {
    return state.disposed;
  }

  /**
   * Latest shared-policy verdict for a session (or null). Informational
   * only: it is not a cached authorization — authorize() asks again.
   */
  function getSharedEvidence(sessionId) {
    const row = sharedStates.get(sessionId);
    return row
      ? { ...row, evidence: { ...row.evidence } }
      : null;
  }

  function __debug() {
    return {
      disposed: state.disposed,
      enabled: isEnabled(),
      paused: isPaused(),
      bound: [...bound.values()].map((row) => ({ ...row })),
      blocked: [...blocked.values()].map((row) => ({ ...row })),
      released: [...released],
      shared: {
        mode: sharedPolicy.mode ?? null,
        sharedKnown: sharedPolicy.sharedKnown === true,
        hasReader: sharedPolicy.hasReader === true,
        sharedAccessEnabled: false,
        policy: typeof sharedPolicy.__debug === 'function' ? sharedPolicy.__debug() : null,
        states: [...sharedStates.entries()].map(([sessionId, row]) => ({
          sessionId,
          ...row,
          evidence: { ...row.evidence },
        })),
      },
    };
  }

  return {
    bind,
    authorize,
    release,
    dispose,
    getBinding,
    isDisposed,
    isEnabled,
    isPaused,
    getSharedEvidence,
    sharedPolicy,
    __debug,
  };
}

/**
 * Resolve the shared policy for one gate. Accepts a createSharedPolicy()
 * object directly, a `sharedPolicy` option, or a raw `sharedReader` seam.
 * No reader => createSharedPolicy() => sharedKnown:false, owner:desk only.
 */
function resolveSharedPolicy(options) {
  if (options && typeof options === 'object' && typeof options.check === 'function') {
    return options;
  }
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.sharedPolicy !== undefined && opts.sharedPolicy !== null) {
    if ((typeof opts.sharedPolicy !== 'object' && typeof opts.sharedPolicy !== 'function')
      || typeof opts.sharedPolicy.check !== 'function') {
      throw new TypeError('createSessionGate: sharedPolicy must expose check()');
    }
    return opts.sharedPolicy;
  }
  const sharedOptions = {};
  if (opts.sharedTimeoutMs !== undefined) sharedOptions.timeoutMs = opts.sharedTimeoutMs;
  if (opts.sharedClock !== undefined) sharedOptions.clock = opts.sharedClock;
  if (opts.sharedReader !== undefined && opts.sharedReader !== null) {
    sharedOptions.reader = opts.sharedReader;
  }
  return createSharedPolicy(sharedOptions);
}
