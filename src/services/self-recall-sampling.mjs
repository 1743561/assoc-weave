/**
 * X-02 / DEC-06 — self_report self_recall sampling helper (pure, no I/O).
 *
 * This is NOT a proof that a self_recall touch was "really" unprimed recall.
 * It only draws a reproducible, blinded sample from the M15-02 touch audit
 * (`fm_touch`: via=self_recall, success=true, attestation=self_report) for
 * X-08 owner blind review. A review label is still a human judgment; it must
 * never be reported as objective proof. X-08's sampling records are not done
 * by this module.
 *
 * Deterministic: the same seed + touch id always gets the same bucket, so a
 * later X-08 run can re-create the exact sample. No persistence is implied.
 */

import { createHash } from 'node:crypto';

export const SELF_RECALL_SAMPLING_VERSION = 'x-02-self-recall-sampling.v1';
export const SELF_RECALL_SAMPLING_RATES = Object.freeze({
  baseline: 0.05,
  intensified: 0.10,
});
export const SELF_RECALL_SAMPLING_DEFAULT_SEED = 'x-02-self-recall-v1';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

/**
 * A candidate is exactly the M15-02 self-report self_recall audit row:
 * a SUCCESSFUL touch whose via is self_recall and whose attestation is the
 * proxy self_report (explore/instrumented and failed attempts are excluded).
 */
export function isSelfRecallSampleCandidate(touch) {
  return Boolean(touch)
    && touch.success === true
    && touch.via === 'self_recall'
    && touch.attestation === 'self_report';
}

function sampleUnit(seed, touchId) {
  const digest = createHash('sha256')
    .update(`${seed}\u0000${touchId}`, 'utf8')
    .digest('hex');
  return Number.parseInt(digest.slice(0, 8), 16) / 0x100000000;
}

function sampleIdFor(seed, touchId) {
  const digest = createHash('sha256')
    .update(`sample\u0000${seed}\u0000${touchId}`, 'utf8')
    .digest('hex');
  return `srs_${digest.slice(0, 16)}`;
}

/**
 * Draw a deterministic sample from already-loaded fm_touch rows.
 *
 * @param {Array<object>} touches
 * @param {{ rate?: number, seed?: string }} [options]
 * @returns {{
 *   ok: true, schema: string, seed: string, rate: number,
 *   eligible: number, sampled: number, samples: Array<object>,
 *   note: string,
 * }}
 */
export function sampleSelfRecallTouches(touches, options = {}) {
  if (!Array.isArray(touches)) throw new TypeError('touches must be an array');
  const opts = options && typeof options === 'object' ? options : {};
  const rate = opts.rate === undefined ? SELF_RECALL_SAMPLING_RATES.baseline : opts.rate;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 1) {
    throw new RangeError('sampling rate must be a finite number in [0, 1]');
  }
  const seed = isNonEmptyString(opts.seed) ? opts.seed : SELF_RECALL_SAMPLING_DEFAULT_SEED;
  const eligible = touches.filter(isSelfRecallSampleCandidate);
  const samples = [];
  for (const touch of eligible) {
    if (!isNonEmptyString(touch.id)) continue;
    if (sampleUnit(seed, touch.id) >= rate) continue;
    samples.push({
      sampleId: sampleIdFor(seed, touch.id),
      touchId: touch.id,
      recordId: touch.recordId ?? null,
      via: 'self_recall',
      attestation: 'self_report',
      at: touch.at ?? null,
      opKey: touch.opKey ?? null,
      sourceRef: touch.sourceRef ?? null,
      reviewStatus: 'pending_x08_owner_blind_review',
      sampled: true,
      sampleConfirmed: null,
    });
  }
  samples.sort((left, right) => (
    String(left.at ?? '').localeCompare(String(right.at ?? ''))
    || String(left.touchId).localeCompare(String(right.touchId))
  ));
  return {
    ok: true,
    schema: SELF_RECALL_SAMPLING_VERSION,
    seed,
    rate,
    eligible: eligible.length,
    sampled: samples.length,
    samples,
    note: 'self_report is self-attestation, not objective proof; labels are X-08 blind-review results (not done here)',
  };
}

/**
 * Convenience wrapper over a Repository-compatible store's M15-02 touch audit.
 * Read-only: only `findTouches` is called; nothing is written.
 */
export function sampleSelfRecallTouchesFromStore(store, options = {}) {
  if (!store || typeof store.findTouches !== 'function') {
    throw new TypeError('store.findTouches is required');
  }
  const touches = store.findTouches({});
  if (!Array.isArray(touches)) throw new TypeError('store.findTouches must return an array');
  return sampleSelfRecallTouches(touches, options);
}
