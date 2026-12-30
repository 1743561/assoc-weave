/**
 * M1-03 placeholder bridge for the M1-05 recall / projection service.
 *
 * The Session Gate + handle call shape is frozen here; the recall service
 * itself is NOT implemented in this milestone. Two ways to hand it in:
 *
 *   1. `options.recallPort` (the preferred, explicit port):
 *        { recall(request) -> {hits, gaps, files, errors} | Promise, read(request) -> file|null | Promise }
 *      `request` is the handle args plus `channelId:'owner:desk'`, a
 *      normalized `topK` and the bound `projection` (may be null).
 *
 *   2. Lazy discovery of `src/services/recall-service.mjs` (M1-05 added it).
 *      When that file exists the bridge imports it on first use and accepts
 *      either `createRecallService({repository, now, ...serviceOptions})`
 *      returning the port above, a default port object, or named
 *      `recall`/`read` exports. `serviceOptions` lets the handle pass
 *      descriptor-bound authorize / sanitizeMemory / isEnabled / isPaused
 *      through to the M1-05 service exactly as its header documents.
 *
 * With no port and no module, recall returns an empty, successful result and
 * read returns null — neither writes anything (no touch).
 */

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DEFAULT_RECALL_SERVICE_URL = new URL('../services/recall-service.mjs', import.meta.url);
export const DEFAULT_RECALL_SERVICE_PATH = fileURLToPath(DEFAULT_RECALL_SERVICE_URL);

function isObject(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function isThenable(value) {
  return isObject(value) && typeof value.then === 'function';
}

export function isRecallPort(value) {
  if (!isObject(value)) return false;
  return typeof value.recall === 'function' || typeof value.read === 'function';
}

/**
 * @param {{ repository?: object, now?: unknown, recallPort?: object | null,
 *           serviceOptions?: object,
 *           moduleUrl?: URL | string, modulePath?: string }} [options]
 */
export function createRecallBridge(options = {}) {
  const repository = options.repository ?? null;
  const now = options.now;
  const explicitPort = isRecallPort(options.recallPort) ? options.recallPort : null;
  const serviceOptions = isObject(options.serviceOptions) ? options.serviceOptions : {};

  let moduleUrl = options.moduleUrl ?? DEFAULT_RECALL_SERVICE_URL;
  if (!(moduleUrl instanceof URL)) moduleUrl = new URL(String(moduleUrl), import.meta.url);
  const modulePath = options.modulePath ?? fileURLToPath(moduleUrl);

  let port = explicitPort;
  let loading = null;
  let loadAttempted = false;
  let loadError = null;

  async function loadFromModule() {
    if (!existsSync(modulePath)) return null;
    try {
      const mod = await import(moduleUrl.href);
      let candidate = null;
      if (typeof mod.createRecallService === 'function') {
        candidate = mod.createRecallService({
          ...serviceOptions,
          repository,
          store: repository,
          now,
        });
        if (isThenable(candidate)) candidate = await candidate;
      } else if (isRecallPort(mod.default)) {
        candidate = mod.default;
      } else if (isRecallPort(mod)) {
        candidate = mod;
      }
      if (!isRecallPort(candidate)) {
        throw new TypeError(
          'services/recall-service.mjs must export createRecallService() or recall/read functions',
        );
      }
      port = candidate;
      return port;
    } catch (error) {
      loadError = error;
      return null;
    }
  }

  /** Returns a port, a Promise<port|null>, or null when no service exists. */
  function resolve() {
    if (port) return port;
    if (loadAttempted && !loading) return null;
    if (loading) return loading;
    if (!existsSync(modulePath)) {
      loadAttempted = true;
      return null;
    }
    loadAttempted = true;
    const pending = loadFromModule();
    loading = pending;
    pending.then(
      () => {
        if (loading === pending) loading = null;
      },
      () => {
        if (loading === pending) loading = null;
      },
    );
    return pending;
  }

  function invoke(target, method, request) {
    if (!target || typeof target[method] !== 'function') return null;
    return target[method](request);
  }

  function viaResolved(resolved, method, request) {
    if (resolved === null || resolved === undefined) return null;
    if (isThenable(resolved)) {
      return Promise.resolve(resolved).then((target) => invoke(target, method, request));
    }
    return invoke(resolved, method, request);
  }

  function recall(request) {
    return viaResolved(resolve(), 'recall', request);
  }

  function read(request) {
    return viaResolved(resolve(), 'read', request);
  }

  function isAvailable() {
    return Boolean(port) || existsSync(modulePath);
  }

  function __debug() {
    return {
      injected: Boolean(explicitPort),
      modulePath,
      available: Boolean(port) || existsSync(modulePath),
      portReady: Boolean(port),
      loadAttempted,
      loading: Boolean(loading) && isThenable(loading),
      loadError: loadError ? String(loadError?.message ?? loadError) : null,
    };
  }

  return { recall, read, isAvailable, __debug };
}
