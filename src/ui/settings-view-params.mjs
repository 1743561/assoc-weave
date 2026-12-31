/**
 * FM-06: whitelist of memory-view query parameters the owner HTTP routes may
 * forward to settings.getViewModel(). Everything else (sessionId, context,
 * channelId, ...) stays ignored: the owner session is fixed by the route.
 *
 * Limits are clamped again by settings-service (recordLimit max 500,
 * offset max 1e6), so this is not an unbounded page request.
 *
 * 2026-12-31 redesign: the audit view has its own page/filter transport.
 * `auditAction`, `auditSince` and `auditUntil` are aliased to the service's
 * existing audit-view field names; auditLimit/auditOffset keep audit paging
 * independent of the memory list's `limit`/`offset`.
 */
export const SETTINGS_VIEW_SEARCH_KEYS = Object.freeze([
  'query',
  'offset',
  'recordLimit',
  'limit',
  'auditAction',
  'auditQuery',
  'auditSince',
  'auditUntil',
  'auditLimit',
  'auditOffset',
]);

const AUDIT_ALIASES = Object.freeze({
  auditAction: 'action',
  auditSince: 'since',
  auditUntil: 'until',
});

export function settingsViewParams(searchParams) {
  const out = {};
  if (!searchParams || typeof searchParams.get !== 'function') return out;
  for (const key of SETTINGS_VIEW_SEARCH_KEYS) {
    const value = searchParams.get(key);
    if (typeof value === 'string') out[AUDIT_ALIASES[key] ?? key] = value;
  }
  return out;
}
