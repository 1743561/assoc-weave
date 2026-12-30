import { MemoryRuleError } from './errors.mjs';

/**
 * ISO-8601 date, or date-time with an explicit UTC/offset designator.
 * A date-time without a zone is rejected so pure rules never depend on the
 * machine's local timezone.
 */
const ISO_8601 = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?([Zz]|[+-]\d{2}:?\d{2}))?$/;

/** ECMAScript Date range: ±8.64e15 ms from the epoch. */
const MAX_EPOCH_MS = 8_640_000_000_000_000;

function invalidTime(value, field) {
  const shown = typeof value === 'string' ? JSON.stringify(value) : String(value);
  return new MemoryRuleError(
    'INVALID',
    `${field} must be an ISO-8601 time, Date, or epoch milliseconds; got ${shown}`,
  );
}

function isRealCalendarDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  // Pure arithmetic: Date.UTC maps years 0..99 to 1900..1999, which would
  // wrongly reject valid ISO dates such as 0050-01-01.
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1];
}

/**
 * Convert a Time value to epoch milliseconds.
 *
 * Accepted: ISO-8601 strings (UTC or explicit offset, or a bare date),
 * `Date` instances and finite numbers. Everything else throws a
 * MemoryRuleError with code `INVALID`.
 *
 * @param {unknown} value
 * @param {string} [field] name used in the error message
 * @returns {number}
 */
export function toEpochMs(value, field = 'time') {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (Number.isFinite(ms) && Math.abs(ms) <= MAX_EPOCH_MS) return ms;
    throw invalidTime(value, field);
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value) && Math.abs(value) <= MAX_EPOCH_MS) return value;
    throw invalidTime(value, field);
  }
  if (typeof value === 'string') {
    const text = value.trim();
    const match = ISO_8601.exec(text);
    if (!match) throw invalidTime(value, field);
    const [, year, month, day] = match;
    if (!isRealCalendarDate(Number(year), Number(month), Number(day))) {
      throw invalidTime(value, field);
    }
    const ms = Date.parse(text);
    if (!Number.isFinite(ms) || Math.abs(ms) > MAX_EPOCH_MS) throw invalidTime(value, field);
    return ms;
  }
  throw invalidTime(value, field);
}

/**
 * Canonical UTC ISO-8601 representation (always `....sssZ`).
 *
 * @param {unknown} value
 * @param {string} [field]
 * @returns {string}
 */
export function toIsoTime(value, field = 'time') {
  return new Date(toEpochMs(value, field)).toISOString();
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidTime(value) {
  try {
    toEpochMs(value);
    return true;
  } catch {
    return false;
  }
}
