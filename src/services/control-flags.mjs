/**
 * M1-06 — shared flag for the owner's global pause (控制面).
 *
 * The flag lives in the existing `fm_meta` table (no schema change):
 *   key   = 'control.global_paused'
 *   value = '1' (paused) | '0' (running)
 *
 * Only the owner control plane writes it. The automatic paths (the recall
 * service and the write service) READ it and fail closed while it is set:
 *   - recall / read return NOT_OWNER / null (no hits, no projection text);
 *   - write-service entry points return NOT_OWNER and leave no rows.
 * The control plane itself never consults this flag, so the owner can still
 * list, delete, revoke etc. while everything automatic is paused.
 *
 * A store without getMeta (small read-only fakes) is treated as "not paused";
 * an unreadable value / a throwing getMeta fails closed (paused).
 */

export const GLOBAL_PAUSE_META_KEY = 'control.global_paused';
export const GLOBAL_PAUSED_VALUE = '1';
export const GLOBAL_RUNNING_VALUE = '0';

/**
 * @param {unknown} raw
 * @returns {boolean}
 */
function isPausedValue(raw) {
  return raw === GLOBAL_PAUSED_VALUE || raw === 'true' || raw === 'paused';
}

/**
 * True when the owner has globally paused automatic recall / write.
 * Never writes. Fails closed when a store has getMeta and it throws.
 *
 * @param {object | null | undefined} store
 * @returns {boolean}
 */
export function isGlobalAutoPaused(store) {
  if (!store || typeof store.getMeta !== 'function') return false;
  try {
    return isPausedValue(store.getMeta(GLOBAL_PAUSE_META_KEY));
  } catch {
    return true;
  }
}
