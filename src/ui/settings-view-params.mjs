/**
 * FM-06: whitelist of memory-view query parameters the owner HTTP routes may
 * forward to settings.getViewModel(). Everything else (sessionId, context,
 * channelId, ...) stays ignored: the owner session is fixed by the route.
 *
 * Limits are clamped again by settings-service (recordLimit max 500,
 * offset max 1e6), so this is not an unbounded page request.
 */
export const SETTINGS_VIEW_SEARCH_KEYS = Object.freeze([
  'query',
  'offset',
  'recordLimit',
  'limit',
]);

export function settingsViewParams(searchParams) {
  const out = {};
  if (!searchParams || typeof searchParams.get !== 'function') return out;
  for (const key of SETTINGS_VIEW_SEARCH_KEYS) {
    const value = searchParams.get(key);
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}
