import { MemoryRuleError } from './errors.mjs';
import { hasVisibleText } from './text.mjs';

function invalid(message) {
  return new MemoryRuleError('INVALID', message);
}

/**
 * Deterministic JSON-like serialization for payload comparison.
 *
 * Object keys are sorted and array order is preserved. Inside objects/arrays
 * it follows JSON's rules for omitted `undefined` object properties and
 * `undefined` array slots. `Date` becomes its ISO string.
 *
 * Values that JSON would collapse get explicit type tags instead: a top-level
 * `undefined`/function/symbol is `@undefined`/`@function`/`@symbol`, and boxed
 * primitives (new Number/String/Boolean) are `@boxed:number:...`, etc. Such
 * tags cannot collide with a JSON-encoded string/number/object/array.
 *
 * `Map`, `Set`, BigInt, non-finite numbers, invalid Date and circular
 * structures are rejected with MemoryRuleError(code = 'INVALID').
 *
 * This is a canonical key for *JSON-compatible* payloads, not a general
 * identity function for arbitrary JavaScript objects.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function stableStringify(value) {
  if (typeof value === 'undefined') return '@undefined';
  if (typeof value === 'function') return '@function';
  if (typeof value === 'symbol') return '@symbol';
  return stringifyValue(value, new Set());
}

/**
 * @param {unknown} value
 * @param {Set<object>} ancestors
 * @returns {string}
 */
function stringifyValue(value, ancestors) {
  if (value === null) return 'null';

  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) {
        throw invalid(`stableStringify: non-finite number ${String(value)} is not supported`);
      }
      return JSON.stringify(value);
    case 'bigint':
      throw invalid('stableStringify: BigInt is not supported');
    case 'undefined':
    case 'function':
    case 'symbol':
      return 'null';
    default:
      break;
  }

  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) throw invalid('stableStringify: Invalid Date is not supported');
    return JSON.stringify(value.toISOString());
  }
  if (value instanceof Number) {
    const number = Number(value);
    if (!Number.isFinite(number)) {
      throw invalid('stableStringify: non-finite boxed number is not supported');
    }
    return `@boxed:number:${JSON.stringify(number)}`;
  }
  if (value instanceof String) {
    return `@boxed:string:${JSON.stringify(String(value))}`;
  }
  if (value instanceof Boolean) {
    return `@boxed:boolean:${value.valueOf() ? 'true' : 'false'}`;
  }
  const objectTag = Object.prototype.toString.call(value);
  if (objectTag === '[object BigInt]') {
    throw invalid('stableStringify: BigInt is not supported');
  }
  if (objectTag === '[object Symbol]') {
    return `@boxed:symbol:${JSON.stringify(value.valueOf().description ?? null)}`;
  }
  if (value instanceof Map || value instanceof Set) {
    throw invalid('stableStringify: Map and Set are not supported');
  }
  if (ancestors.has(value)) {
    throw invalid('stableStringify: circular structures are not supported');
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const parts = [];
      for (let index = 0; index < value.length; index += 1) {
        parts.push(stringifyValue(value[index], ancestors));
      }
      return `[${parts.join(',')}]`;
    }

    const parts = [];
    for (const key of Object.keys(value).sort()) {
      const child = value[key];
      if (child === undefined || typeof child === 'function' || typeof child === 'symbol') {
        continue; // JSON omits these object properties
      }
      parts.push(`${JSON.stringify(key)}:${stringifyValue(child, ancestors)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * @typedef {Object} IdempotencyEntry
 * @property {string} method
 * @property {string} payloadKey
 * @property {'pending' | 'done'} status
 * @property {unknown} result
 * @property {Promise<unknown>} promise
 */

/**
 * In-memory idempotency ledger for one process.
 *
 * `execute({opKey, method, payload}, fn)`:
 * - same opKey + same method + same canonical payload → cached result, `replayed:true`
 * - same opKey with a different method or payload → MemoryRuleError('OPKEY_CONFLICT')
 * - concurrent duplicates share one in-flight execution (fn runs once); the
 *   initiator gets `replayed:false`, joiners get `replayed:true`, and all get
 *   the same `result` value
 * - if fn throws/rejects, nothing is cached: that entry is removed and a later
 *   call with the same opKey runs fn again
 *
 * Results are cached by reference (M0 fake, no persistence, no cloning).
 * Completed entries are kept for the lifetime of the ledger instance.
 */
export class IdempotencyLedger {
  /** @type {Map<string, IdempotencyEntry>} */
  #entries = new Map();

  /**
   * @template T
   * @param {{ opKey?: unknown, method?: unknown, payload?: unknown }} request
   * @param {() => T | Promise<T>} fn
   * @returns {Promise<{ replayed: boolean, result: T }>}
   */
  async execute(request, fn) {
    if (request === null || typeof request !== 'object' || Array.isArray(request)) {
      throw invalid('IdempotencyLedger.execute: request must be an object');
    }
    const { opKey, method, payload } = request;
    if (!hasVisibleText(opKey)) {
      throw invalid('IdempotencyLedger.execute: opKey must be a non-empty string');
    }
    if (!hasVisibleText(method)) {
      throw invalid('IdempotencyLedger.execute: method must be a non-empty string');
    }
    if (typeof fn !== 'function') {
      throw invalid('IdempotencyLedger.execute: fn must be a function');
    }

    const payloadKey = stableStringify(payload);
    const existing = this.#entries.get(opKey);
    if (existing) {
      if (existing.method !== method || existing.payloadKey !== payloadKey) {
        throw new MemoryRuleError(
          'OPKEY_CONFLICT',
          `opKey ${JSON.stringify(opKey)} was already used with a different method or payload`,
        );
      }
      const result = await existing.promise;
      return { replayed: true, result };
    }

    /** @type {IdempotencyEntry} */
    const entry = {
      method,
      payloadKey,
      status: 'pending',
      result: undefined,
      promise: /** @type {Promise<unknown>} */ (undefined),
    };
    /** @type {(value: unknown) => void} */
    let resolveEntry;
    /** @type {(reason?: unknown) => void} */
    let rejectEntry;
    entry.promise = new Promise((resolve, reject) => {
      resolveEntry = resolve;
      rejectEntry = reject;
    });
    // Put the in-flight record in place BEFORE fn can run. A second call that
    // arrives while fn is awaiting will find this entry and share its promise.
    this.#entries.set(opKey, entry);

    (async () => {
      try {
        const result = await fn();
        entry.result = result;
        entry.status = 'done';
        resolveEntry(result);
      } catch (error) {
        // Failures are not cached. Remove our own placeholder only.
        if (this.#entries.get(opKey) === entry) this.#entries.delete(opKey);
        rejectEntry(error);
      }
    })();

    const result = await entry.promise;
    return { replayed: false, result };
  }
}
