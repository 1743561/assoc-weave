/**
 * X-08 short-term sampling helpers (pure, deterministic, no I/O, no clock).
 *
 * Short-term sampling means: take a trailing short window (default 7 days,
 * matching the "最近 7 天" wording in the instrument-pack questionnaire) ended
 * at each source's latest real timestamp (or an explicit anchor), instead of
 * waiting for a 30-day follow-up. It never creates labels or questionnaire
 * answers and never writes any database.
 */

export const X08_SHORT_SAMPLING_VERSION = 'x08-short-sampling.v1';
export const X08_DEFAULT_SHORT_WINDOW_DAYS = 7;
export const DAY_MS = 24 * 60 * 60 * 1000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function toEpochMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/** Cutoff = anchor − windowDays (trailing window includes both endpoints). */
export function windowCutoffMs(anchorMs, windowDays = X08_DEFAULT_SHORT_WINDOW_DAYS) {
  if (!Number.isFinite(anchorMs)) throw new TypeError('anchorMs must be a finite epoch ms number');
  if (!Number.isInteger(windowDays) || windowDays <= 0) {
    throw new RangeError('windowDays must be a positive integer');
  }
  return anchorMs - windowDays * DAY_MS;
}

/** Latest valid time among items, or null when none has a valid time. */
export function latestEpochMs(items, getTime = (item) => item?.at) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  let latest = null;
  for (const item of items) {
    const ms = toEpochMs(getTime(item));
    if (ms === null) continue;
    if (latest === null || ms > latest) latest = ms;
  }
  return latest;
}

/**
 * Filter items to the trailing window ended at anchorMs (inclusive).
 * `anchorMs` defaults to the latest valid item time; invalid timestamps are
 * excluded and counted. Does not mutate inputs.
 */
export function filterItemsInWindow(items, getTime, options = {}) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  const opts = isPlainObject(options) ? options : {};
  const windowDays = opts.windowDays ?? X08_DEFAULT_SHORT_WINDOW_DAYS;
  const anchorMs = opts.anchorMs ?? latestEpochMs(items, getTime);
  if (anchorMs === null || anchorMs === undefined) {
    return {
      anchorMs: null,
      cutoffMs: null,
      windowDays,
      items: [],
      stats: { total: items.length, inWindow: 0, older: 0, future: 0, invalid: items.length },
    };
  }
  if (!Number.isFinite(anchorMs)) throw new TypeError('anchorMs must be a finite epoch ms number');
  const cutoffMs = windowCutoffMs(anchorMs, windowDays);
  const kept = [];
  const stats = { total: items.length, inWindow: 0, older: 0, future: 0, invalid: 0 };
  for (const item of items) {
    const ms = toEpochMs(getTime(item));
    if (ms === null) {
      stats.invalid += 1;
      continue;
    }
    if (ms < cutoffMs) {
      stats.older += 1;
      continue;
    }
    if (ms > anchorMs) {
      stats.future += 1;
      continue;
    }
    kept.push(item);
    stats.inWindow += 1;
  }
  return { anchorMs, cutoffMs, windowDays, items: kept, stats };
}

/** YYYY-MM-DD date string for an epoch ms (UTC date). */
export function dateOfMs(ms) {
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

/** Inclusive calendar-date cutoff (YYYY-MM-DD) for a diary window. */
export function diaryCutoffDate(anchorDate, windowDays = X08_DEFAULT_SHORT_WINDOW_DAYS) {
  if (typeof anchorDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(anchorDate)) {
    throw new TypeError('anchorDate must be YYYY-MM-DD');
  }
  if (!Number.isInteger(windowDays) || windowDays <= 0) {
    throw new RangeError('windowDays must be a positive integer');
  }
  const anchorMs = Date.parse(`${anchorDate}T00:00:00.000Z`);
  if (!Number.isFinite(anchorMs)) throw new TypeError('anchorDate is not a valid date');
  // Include `windowDays` calendar dates ending at anchorDate (inclusive).
  return new Date(anchorMs - (windowDays - 1) * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Filter diary paragraphs (items carry diaryDate YYYY-MM-DD) to the trailing
 * `windowDays` dates ending at the latest diary date (or explicit anchorDate).
 * Undated items are excluded and counted as invalid.
 */
export function filterDiaryItemsInWindow(items, options = {}) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  const opts = isPlainObject(options) ? options : {};
  const windowDays = opts.windowDays ?? X08_DEFAULT_SHORT_WINDOW_DAYS;
  const dates = items
    .map((item) => item?.diaryDate)
    .filter((date) => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date))
    .sort();
  const anchorDate = opts.anchorDate ?? (dates.length > 0 ? dates[dates.length - 1] : null);
  if (anchorDate === null || anchorDate === undefined) {
    return {
      anchorDate: null,
      cutoffDate: null,
      windowDays,
      items: [],
      stats: { total: items.length, inWindow: 0, older: 0, future: 0, invalid: items.length },
    };
  }
  const cutoffDate = diaryCutoffDate(anchorDate, windowDays);
  const kept = [];
  const stats = { total: items.length, inWindow: 0, older: 0, future: 0, invalid: 0 };
  for (const item of items) {
    const date = item?.diaryDate;
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      stats.invalid += 1;
      continue;
    }
    if (date < cutoffDate) {
      stats.older += 1;
      continue;
    }
    if (date > anchorDate) {
      stats.future += 1;
      continue;
    }
    kept.push(item);
    stats.inWindow += 1;
  }
  return { anchorDate, cutoffDate, windowDays, items: kept, stats };
}
