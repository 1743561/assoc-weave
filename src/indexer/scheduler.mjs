/**
 * M15-03 post-commit index catch-up scheduler.
 *
 * `handle.write` must not wait for a full canonical diff before returning.
 * schedule() only sets a pending flag; the actual catchUp runs on a later
 * event-loop turn (setImmediate by default). Concurrent successful writes are
 * coalesced while a drain waits for its turn; a schedule() arriving while an
 * async catchUp() is in flight causes exactly one follow-up pass after that
 * in-flight pass settles (never two overlapping catchUps).
 *
 * Errors are not swallowed: the error is passed to `onError(error, result?)`
 * and kept in `stats().lastError`. The indexer itself persists
 * index_retry/index_last_error and an aw_audit `index_failed` row before
 * catchUp returns { ok:false, ... }, so both views stay queryable. No timer is
 * created; this is one deferred run per burst of writes.
 */

function isThenable(value) {
  return value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function';
}

function defaultNextTurn(callback) {
  if (typeof globalThis.setImmediate === 'function') {
    return globalThis.setImmediate(callback);
  }
  return globalThis.setTimeout(callback, 0);
}

/**
 * @param {{
 *   indexer: { catchUp: () => unknown },
 *   onError?: (error: Error, result?: unknown) => void,
 *   nextTurn?: (callback: () => void) => unknown,
 * }} options
 */
export function createIndexScheduler(options = {}) {
  const indexer = options.indexer;
  if (!indexer || typeof indexer.catchUp !== 'function') {
    throw new TypeError('createIndexScheduler: indexer must expose catchUp()');
  }
  if (options.onError !== undefined && typeof options.onError !== 'function') {
    throw new TypeError('createIndexScheduler: onError must be a function');
  }
  const onError = options.onError ?? null;
  const nextTurn = typeof options.nextTurn === 'function' ? options.nextTurn : defaultNextTurn;

  let pending = false;
  let draining = null;
  let lastError = null;
  let runs = 0;

  function reportError(error, result) {
    lastError = error instanceof Error ? error : new Error(String(error));
    if (onError !== null) {
      try {
        onError(lastError, result);
      } catch {
        // An error reporter must not break the drain loop.
      }
    }
  }

  function startDrain() {
    let resolveDrain;
    draining = new Promise((resolve) => {
      resolveDrain = resolve;
    });
    nextTurn(() => {
      (async () => {
        try {
          while (pending) {
            pending = false;
            runs += 1;
            try {
              let result = indexer.catchUp();
              if (isThenable(result)) result = await result;
              if (result && result.ok === false) {
                const error = new Error(result.detail ?? 'index catch-up failed');
                error.code = result.code ?? 'INDEX_FAILED';
                error.result = result;
                reportError(error, result);
              } else {
                lastError = null;
              }
            } catch (error) {
              reportError(error);
            }
          }
        } finally {
          draining = null;
          resolveDrain();
        }
      })();
    });
  }

  /** Mark the index dirty; run (or coalesce into) one deferred drain. */
  function schedule() {
    pending = true;
    if (draining === null) startDrain();
  }

  /** Resolve after all currently scheduled/in-flight drains have finished. */
  async function whenIdle() {
    while (draining !== null) {
      await draining;
    }
  }

  function stats() {
    return {
      scheduled: draining !== null,
      pending,
      runs,
      lastError: lastError === null ? null : lastError.message,
    };
  }

  return Object.freeze({ schedule, whenIdle, stats });
}
