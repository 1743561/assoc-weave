/**
 * G1 — provider-owned lazy / low-peak maintenance scheduling (no timers).
 *
 * The architecture says: no new fish timer. `curiosity_decay` / expiry /
 * Encounter TTL / index retry run on the provider's own maintenance round —
 * "the next owner:desk round lazy catch-up plus a daily low-peak sweep".
 *
 * This module only answers two questions, synchronously and from persisted
 * `aw_meta` watermarks:
 *
 *   - `lazy`  : at most once per rolling interval (default: 1 hour). The
 *               first owner:desk round after deployment is due.
 *   - `sweep` : at most once per UTC day, and only inside the low-peak UTC
 *               hour window (default: 02:00–05:59 UTC). A missed window stays
 *               due for the next low-peak round; absolute-age decay never
 *               depends on the schedule being hit.
 *
 * The caller (handle.mjs) still owns the Session Gate / owner:desk /
 * global-pause checks; this module never authorizes anything and never
 * writes a domain row. It only records the watermark AFTER a gated run
 * succeeded (`mark(plan)`).
 *
 * aw_meta keys (all values are strings, like every aw_meta value):
 *   maintenance.lazy_at    ISO time of the last accepted lazy/sweep run
 *   maintenance.sweep_day  UTC YYYY-MM-DD of the last accepted low-peak sweep
 */

import { toEpochMs, toIsoTime } from '../core/time.mjs';

export const MAINTENANCE_META = Object.freeze({
  LAZY_AT: 'maintenance.lazy_at',
  SWEEP_DAY: 'maintenance.sweep_day',
});

export const DEFAULT_LAZY_INTERVAL_MS = 60 * 60 * 1000;
export const DEFAULT_LOW_PEAK_HOURS_UTC = Object.freeze([2, 3, 4, 5]);

function normalizeHours(raw) {
  if (raw === undefined || raw === null) return [...DEFAULT_LOW_PEAK_HOURS_UTC];
  if (!Array.isArray(raw)) {
    throw new TypeError('maintenance lowPeakHoursUtc must be an array of UTC hours (0..23)');
  }
  const hours = [...new Set(raw)];
  for (const hour of hours) {
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
      throw new TypeError('maintenance lowPeakHoursUtc must be an array of UTC hours (0..23)');
    }
  }
  return hours.sort((a, b) => a - b);
}

function dayKeyOfIso(iso) {
  return iso.slice(0, 10);
}

/**
 * @param {{ store?: object | null, now?: Function | unknown,
 *           lazyIntervalMs?: number, lowPeakHoursUtc?: number[] }} [options]
 */
export function createMaintenanceScheduler(options = {}) {
  const opts = options ?? {};
  const store = opts.store ?? null;
  const nowOption = opts.now;
  const lazyIntervalMs = opts.lazyIntervalMs === undefined
    ? DEFAULT_LAZY_INTERVAL_MS
    : opts.lazyIntervalMs;
  if (!Number.isFinite(lazyIntervalMs) || lazyIntervalMs < 0) {
    throw new TypeError('maintenance lazyIntervalMs must be a non-negative finite number');
  }
  const lowPeakHoursUtc = normalizeHours(opts.lowPeakHoursUtc);
  const lowPeakHourSet = new Set(lowPeakHoursUtc);

  function resolveNow(value) {
    const raw = value === undefined || value === null
      ? (typeof nowOption === 'function' ? nowOption() : (nowOption ?? new Date()))
      : value;
    return toIsoTime(raw, 'now');
  }

  function readMeta(key) {
    try {
      return typeof store?.getMeta === 'function' ? store.getMeta(key) : null;
    } catch {
      return null;
    }
  }

  function writeMeta(key, value) {
    try {
      if (typeof store?.setMeta !== 'function') return false;
      store.setMeta(key, value);
      return true;
    } catch {
      return false;
    }
  }

  /** Pure-ish due calculation; reads two aw_meta values, writes nothing. */
  function plan(nowValue) {
    const now = resolveNow(nowValue);
    const nowMs = toEpochMs(now, 'now');
    const hour = new Date(nowMs).getUTCHours();
    const lowPeak = lowPeakHourSet.has(hour);

    let lastLazyAt = null;
    const rawLazyAt = readMeta(MAINTENANCE_META.LAZY_AT);
    if (typeof rawLazyAt === 'string' && rawLazyAt.length > 0) {
      try {
        lastLazyAt = toIsoTime(rawLazyAt, 'maintenance.lazy_at');
      } catch {
        lastLazyAt = null; // an unreadable watermark is ignored: run once to heal it
      }
    }
    const lastLazyMs = lastLazyAt === null ? null : toEpochMs(lastLazyAt, 'maintenance.lazy_at');
    // A clock that moved backwards (NTP correction / manual rollback) must not
    // lock the lazy round until real time catches up to the old watermark.
    const clockRolledBack = lastLazyMs !== null && nowMs < lastLazyMs;
    const lazy = lastLazyMs === null
      || clockRolledBack
      || nowMs - lastLazyMs >= lazyIntervalMs;

    const day = dayKeyOfIso(now);
    const lastSweepDay = readMeta(MAINTENANCE_META.SWEEP_DAY);
    const sweep = lowPeak && lastSweepDay !== day;

    return {
      now,
      nowMs,
      hour,
      lowPeak,
      lazy,
      sweep,
      clockRolledBack,
      lastLazyAt,
      lastSweepDay: typeof lastSweepDay === 'string' ? lastSweepDay : null,
    };
  }

  /**
   * Record an accepted run. A lazy run sets the rolling watermark; a sweep
   * (only when the plan says the low-peak window is open and the day differs)
   * also stamps the UTC day. The caller must have completed an authorized
   * run before calling this.
   */
  function mark(planValue) {
    if (!planValue || typeof planValue !== 'object') return false;
    const now = typeof planValue.now === 'string' ? planValue.now : resolveNow(planValue.now);
    const wroteLazy = writeMeta(MAINTENANCE_META.LAZY_AT, now);
    if (planValue.sweep === true) writeMeta(MAINTENANCE_META.SWEEP_DAY, dayKeyOfIso(now));
    return wroteLazy;
  }

  function __debug() {
    return {
      lazyIntervalMs,
      lowPeakHoursUtc: [...lowPeakHoursUtc],
      metaKeys: { ...MAINTENANCE_META },
    };
  }

  return { plan, mark, __debug };
}
