/**
 * X-01 anchor safety notice (pure helpers, no I/O).
 *
 * The notice state lives in am_meta under `anchor_safety_notice.v1:<recordId>`
 * as JSON containing only ids / status / timestamps — never gist or herWords
 * (deletion_residual scans am_meta for the erased body text). The readable
 * notice content is derived from the canonical anchor record at read time.
 *
 *   pending -> acknowledged   (owner has seen/confirmed the safety notice)
 *   pending|acknowledged -> revoked  (owner revoked: record is forgotten)
 */
export const ANCHOR_SAFETY_NOTICE_PREFIX = 'anchor_safety_notice.v1:';

export const ANCHOR_SAFETY_NOTICE_STATUS = Object.freeze({
  PENDING: 'pending',
  ACKNOWLEDGED: 'acknowledged',
  REVOKED: 'revoked',
});

export function anchorSafetyNoticeKey(recordId) {
  return `${ANCHOR_SAFETY_NOTICE_PREFIX}${recordId}`;
}

export function isSafetyAnchorRecord(record) {
  return Boolean(record)
    && record.entry === 'anchor'
    && record.anchorKind === 'safety';
}

/**
 * Read the small am_meta state row. Bad/absent JSON is "no state yet"
 * (the view then falls back to pending, or revoked for a forgotten record).
 */
export function readAnchorSafetyNotice(source, recordId) {
  if (
    !source
    || typeof source.getMeta !== 'function'
    || typeof recordId !== 'string'
    || recordId.length === 0
  ) return null;
  let raw;
  try {
    raw = source.getMeta(anchorSafetyNoticeKey(recordId));
  } catch {
    return null;
  }
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function anchorSafetyNoticeStatus(record, meta) {
  if (record && record.state === 'forgotten') return ANCHOR_SAFETY_NOTICE_STATUS.REVOKED;
  const status = meta && typeof meta.status === 'string' ? meta.status : null;
  if (
    status === ANCHOR_SAFETY_NOTICE_STATUS.PENDING
    || status === ANCHOR_SAFETY_NOTICE_STATUS.ACKNOWLEDGED
    || status === ANCHOR_SAFETY_NOTICE_STATUS.REVOKED
  ) return status;
  return ANCHOR_SAFETY_NOTICE_STATUS.PENDING;
}

/**
 * Owner-visible notice view: what was recorded, from where, and the undo hint.
 * All readable content comes from canonical record fields, not duplicated meta.
 */
export function anchorSafetyNoticeView(record, meta) {
  const status = anchorSafetyNoticeStatus(record, meta);
  let message;
  if (status === ANCHOR_SAFETY_NOTICE_STATUS.PENDING) {
    message = `安全相关记忆已暂存：${record.gist ?? ''}。请主人确认；如不希望记住，可撤销。`;
  } else if (status === ANCHOR_SAFETY_NOTICE_STATUS.ACKNOWLEDGED) {
    message = `安全相关记忆已确认保留：${record.gist ?? ''}。如不希望记住，仍可撤销。`;
  } else {
    message = '这条安全相关记忆已撤销并遗忘。';
  }
  return {
    noticeId: record.id,
    recordId: record.id,
    anchorKind: 'safety',
    status,
    gist: record.gist ?? '',
    herWords: record.herWords ?? null,
    anchorSourceRef: record.anchorSourceRef ?? null,
    ownerConfirmed: record.ownerConfirmed === true,
    reviewAt: record.reviewAt ?? null,
    pinned: record.pinned === true,
    state: record.state ?? null,
    createdAt: record.createdAt ?? null,
    acknowledgedAt: meta?.acknowledgedAt ?? null,
    revokedAt: meta?.revokedAt ?? null,
    canRevoke: status !== ANCHOR_SAFETY_NOTICE_STATUS.REVOKED
      && record.state !== 'forgotten',
    message,
  };
}
