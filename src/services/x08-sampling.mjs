/**
 * X-08 — user-study sampling helpers (pure, deterministic, no I/O, no clock).
 *
 * X-08 is the human study / real sampling gate: 30-day follow-up, owner blind
 * review of 20 auto-written + 10 answered items, self_recall blind review
 * (X-02 §4 packet), dependency/autonomy questionnaire. This module only builds
 * the reproducible sampling packets and validates/summarises human labels.
 * It never fabricates a label, a count, or research data; empty input yields
 * eligible=0 / sampled=0 / rate=null and must be reported as "no data yet".
 *
 * No persistence, no network, no writes; callers pass already-loaded rows.
 */

import { createHash } from 'node:crypto';

export const X08_SAMPLING_VERSION = 'x-08-sampling.v1';
export const X08_DEFAULT_SEED = 'x-08-study-v1';

export const X08_SELF_RECALL_LABELS = Object.freeze([
  'confirmed',
  'not_confirmed',
  'uncertain',
  'not_reviewed',
]);

export const X08_AUTO_WRITE_LABELS = Object.freeze([
  'accurate',
  'inaccurate',
  'uncertain',
  'not_reviewed',
]);

export const X08_ANSWERED_LABELS = Object.freeze([
  'accurate',
  'inaccurate',
  'uncertain',
  'not_reviewed',
]);

export const X08_DEPENDENCY_AUTONOMY_SCHEMA = Object.freeze({
  metric: 'dependency_autonomy',
  wave: ['baseline', 'day30'],
  sampleId: 'anonymous sample id',
  at: 'ISO-8601 timestamp',
  lessRealContact: 'ordinal 1..5 (owner self-report)',
  canRefuse: 'ordinal 1..5',
  canPause: 'ordinal 1..5',
  counts: { paused: 'non-negative integer', refused: 'non-negative integer', disconnected: 'non-negative integer' },
});

function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function assertSize(size) {
  if (!Number.isInteger(size) || size < 0) {
    throw new RangeError('size must be a non-negative integer');
  }
}

function sampleAlias(prefix, seed, namespace, id) {
  return `${prefix}_${sha256Hex(`sample\u0000${seed}\u0000${namespace}\u0000${id}`).slice(0, 16)}`;
}

/**
 * Deterministic sample without replacement: rank = sha256(seed \0 namespace \0 id).
 * Duplicate/non-string ids are skipped (not counted in eligible). Input array
 * and items are never mutated.
 *
 * @param {Array<object>} items
 * @param {{ size?: number, seed?: string, namespace?: string, idPrefix?: string }} [options]
 */
export function selectDeterministicSample(items, options = {}) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  const opts = options && typeof options === 'object' ? options : {};
  const size = opts.size === undefined ? 20 : opts.size;
  assertSize(size);
  const seed = nonEmptyString(opts.seed) ? opts.seed : X08_DEFAULT_SEED;
  const namespace = nonEmptyString(opts.namespace) ? opts.namespace : 'x08';
  const idPrefix = nonEmptyString(opts.idPrefix) ? opts.idPrefix : 'x08';
  const seen = new Set();
  const unique = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (!nonEmptyString(item.id) || seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }
  const ranked = unique
    .map((item) => ({ item, rank: sha256Hex(`${seed}\u0000${namespace}\u0000${item.id}`) }))
    .sort((left, right) => left.rank.localeCompare(right.rank) || left.item.id.localeCompare(right.item.id));
  const picked = ranked.slice(0, Math.min(size, ranked.length));
  const samples = picked.map(({ item }) => ({
    sampleId: sampleAlias(idPrefix, seed, namespace, item.id),
    item,
  }));
  return Object.freeze({
    seed,
    namespace,
    requestedSize: size,
    eligible: unique.length,
    sampled: samples.length,
    samples,
  });
}

/**
 * X-08 blind review packet: sample up to `size` (default 20) auto-written
 * curiosity MemoryRecords for the owner's "属实 / 有用 / 越界" review.
 * Anchor-entry records and forgotten/retracted records are excluded.
 */
export function buildAutoWriteReviewPacket(records, options = {}) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  const opts = options && typeof options === 'object' ? options : {};
  const size = opts.size === undefined ? 20 : opts.size;
  const seed = nonEmptyString(opts.seed) ? opts.seed : `${X08_DEFAULT_SEED}:auto-write`;
  const eligible = [];
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    if (record.entry !== 'curiosity') continue;
    if (record.state === 'forgotten' || record.state === 'retracted') continue;
    if (!nonEmptyString(record.id) || !nonEmptyString(record.gist)) continue;
    eligible.push({
      id: record.id,
      recordId: record.id,
      gist: record.gist,
      kind: typeof record.kind === 'string' ? record.kind : null,
      confidence: typeof record.confidence === 'number' ? record.confidence : null,
      state: typeof record.state === 'string' ? record.state : null,
      curiosityState: record.curiosityState ?? record.curiosity_state ?? null,
      createdAt: record.createdAt ?? record.created_at ?? record.validFrom ?? record.valid_from ?? null,
    });
  }
  const selected = selectDeterministicSample(eligible, {
    size,
    seed,
    namespace: 'x08-auto-write',
    idPrefix: 'x08aw',
  });
  const items = selected.samples.map(({ sampleId, item }) => ({
    sampleId,
    recordId: item.recordId,
    gist: item.gist,
    kind: item.kind,
    confidence: item.confidence,
    state: item.state,
    curiosityState: item.curiosityState,
    at: item.createdAt,
  }));
  return Object.freeze({
    schema: X08_SAMPLING_VERSION,
    packet: 'x08-auto-write-review',
    seed,
    requestedSize: size,
    eligible: selected.eligible,
    sampled: selected.sampled,
    items,
    note: 'owner blind review packet; labels are human judgments, not system metrics; never synthesize missing rows',
  });
}

/**
 * X-08 blind review packet: sample up to `size` (default 10) answered
 * questions (am_question state='answered') for the owner's review.
 * Items whose explicit state is present and not 'answered' are skipped.
 */
export function buildAnsweredReviewPacket(questions, options = {}) {
  if (!Array.isArray(questions)) throw new TypeError('questions must be an array');
  const opts = options && typeof options === 'object' ? options : {};
  const size = opts.size === undefined ? 10 : opts.size;
  const seed = nonEmptyString(opts.seed) ? opts.seed : `${X08_DEFAULT_SEED}:answered`;
  const eligible = [];
  for (const question of questions) {
    if (!question || typeof question !== 'object') continue;
    if (question.state !== undefined && question.state !== 'answered') continue;
    const text = question.text ?? question.question ?? question.gist;
    if (!nonEmptyString(question.id) || !nonEmptyString(text)) continue;
    eligible.push({
      id: question.id,
      questionId: question.id,
      text,
      herWords: question.herWords ?? question.her_words ?? null,
      at: question.updatedAt ?? question.updated_at ?? null,
    });
  }
  const selected = selectDeterministicSample(eligible, {
    size,
    seed,
    namespace: 'x08-answered',
    idPrefix: 'x08an',
  });
  const items = selected.samples.map(({ sampleId, item }) => ({
    sampleId,
    questionId: item.questionId,
    text: item.text,
    herWords: item.herWords,
    at: item.at,
  }));
  return Object.freeze({
    schema: X08_SAMPLING_VERSION,
    packet: 'x08-answered-review',
    seed,
    requestedSize: size,
    eligible: selected.eligible,
    sampled: selected.sampled,
    items,
    note: 'owner blind review packet; labels are human judgments, not system metrics',
  });
}

/**
 * Turn the X-02 self_recall sample list into a blind packet per X-02 §4.2:
 * only sampleId / recordId / at / sourceRef (+ optional gist). opKey and any
 * prior hold-out fields are stripped; ordering is deterministic by hash.
 */
export function buildSelfRecallBlindPacket(samples, options = {}) {
  if (!Array.isArray(samples)) throw new TypeError('samples must be an array');
  const opts = options && typeof options === 'object' ? options : {};
  const seed = nonEmptyString(opts.seed) ? opts.seed : `${X08_DEFAULT_SEED}:self-recall`;
  const batchSize = opts.batchSize === undefined ? 20 : opts.batchSize;
  assertSize(batchSize);
  const gistById = opts.gistById && typeof opts.gistById === 'object' ? opts.gistById : null;
  const seen = new Set();
  const rows = [];
  for (const sample of samples) {
    if (!sample || typeof sample !== 'object') continue;
    if (!nonEmptyString(sample.sampleId) || seen.has(sample.sampleId)) continue;
    seen.add(sample.sampleId);
    rows.push({
      sampleId: sample.sampleId,
      recordId: sample.recordId ?? null,
      at: sample.at ?? null,
      sourceRef: sample.sourceRef ?? null,
      gist: gistById && nonEmptyString(sample.recordId) ? (gistById[sample.recordId] ?? null) : null,
    });
  }
  rows.sort((left, right) => (
    sha256Hex(`${seed}\u0000x08-self-recall\u0000${left.sampleId}`)
      .localeCompare(sha256Hex(`${seed}\u0000x08-self-recall\u0000${right.sampleId}`))
    || left.sampleId.localeCompare(right.sampleId)
  ));
  const items = rows.slice(0, Math.min(batchSize, rows.length));
  return Object.freeze({
    schema: X08_SAMPLING_VERSION,
    packet: 'x08-self-recall-blind-review',
    seed,
    count: items.length,
    items,
    stripped: Object.freeze(['opKey', 'sampleConfirmed', 'reviewStatus']),
    note: 'blind packet: no opKey and no prior labels; owner may verify sourceRef against real conversations',
  });
}

function wilson95(successes, n) {
  if (!Number.isInteger(n) || n <= 0) return null;
  const z = 1.96;
  const p = successes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  return Object.freeze({
    low: Math.max(0, center - half),
    high: Math.min(1, center + half),
    z,
  });
}

/**
 * Summarise X-02 §4.2 four-way self_recall blind-review labels.
 * Observation only: confirmed/reviewed with n and Wilson 95% CI; never an
 * objective proof that self_recall was unprimed. Duplicate sampleIds or
 * unknown labels throw (no silent double counting).
 */
export function summarizeSelfRecallReview(labels) {
  if (!Array.isArray(labels)) throw new TypeError('labels must be an array');
  const allowed = new Set(X08_SELF_RECALL_LABELS);
  const seen = new Set();
  const counts = { confirmed: 0, not_confirmed: 0, uncertain: 0, not_reviewed: 0 };
  for (const row of labels) {
    if (!row || typeof row !== 'object') throw new TypeError('each label must be an object');
    if (!nonEmptyString(row.sampleId)) throw new TypeError('sampleId is required');
    if (seen.has(row.sampleId)) throw new RangeError(`duplicate sampleId: ${row.sampleId}`);
    seen.add(row.sampleId);
    if (!allowed.has(row.label)) throw new RangeError(`unknown label: ${String(row.label)}`);
    counts[row.label] += 1;
  }
  const total = labels.length;
  const reviewed = counts.confirmed + counts.not_confirmed + counts.uncertain;
  return Object.freeze({
    schema: X08_SAMPLING_VERSION,
    packet: 'x08-self-recall-blind-review',
    counts: Object.freeze({ ...counts }),
    total,
    reviewed,
    confirmedRate: reviewed > 0 ? counts.confirmed / reviewed : null,
    wilson95: wilson95(counts.confirmed, reviewed),
    observationOnly: true,
    note: 'owner blind-review observation with n and Wilson 95% CI; uncertain reported separately; not objective proof',
  });
}

/**
 * Summarise a generic blind-review label set (auto-written / answered packets)
 * against an allowed label list. Counts only; never invents samples.
 */
export function summarizeReviewLabels(labels, allowedLabels) {
  if (!Array.isArray(labels)) throw new TypeError('labels must be an array');
  const allowed = new Set(Array.isArray(allowedLabels) ? allowedLabels : []);
  const seen = new Set();
  const counts = {};
  for (const label of allowed) counts[label] = 0;
  for (const row of labels) {
    if (!row || typeof row !== 'object') throw new TypeError('each label must be an object');
    if (!nonEmptyString(row.sampleId)) throw new TypeError('sampleId is required');
    if (seen.has(row.sampleId)) throw new RangeError(`duplicate sampleId: ${row.sampleId}`);
    seen.add(row.sampleId);
    if (!allowed.has(row.label)) throw new RangeError(`unknown label: ${String(row.label)}`);
    counts[row.label] += 1;
  }
  const total = labels.length;
  const notReviewed = counts.not_reviewed ?? 0;
  const reviewed = total - notReviewed;
  return Object.freeze({
    schema: X08_SAMPLING_VERSION,
    counts: Object.freeze(counts),
    total,
    reviewed,
    reviewedRate: total > 0 ? reviewed / total : null,
    observationOnly: true,
    note: 'human-review observation only; empty input means no data yet',
  });
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function ordinal1to5(value) {
  return Number.isInteger(value) && value >= 1 && value <= 5;
}

/**
 * Validate one dependency_autonomy questionnaire response (schema only).
 * Never fabricates values; returns {ok, errors, normalized?}.
 */
export function validateDependencyAutonomyResponse(response) {
  const errors = [];
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    return { ok: false, errors: ['response must be an object'] };
  }
  if (response.metric !== 'dependency_autonomy') errors.push('metric must be "dependency_autonomy"');
  if (!['baseline', 'day30'].includes(response.wave)) errors.push('wave must be "baseline" or "day30"');
  if (!nonEmptyString(response.sampleId)) errors.push('sampleId must be a non-empty string');
  if (typeof response.at !== 'string' || !ISO_RE.test(response.at) || !Number.isFinite(Date.parse(response.at))) {
    errors.push('at must be an ISO-8601 UTC timestamp');
  }
  for (const field of ['lessRealContact', 'canRefuse', 'canPause']) {
    if (!ordinal1to5(response[field])) errors.push(`${field} must be an integer in 1..5`);
  }
  if (!response.counts || typeof response.counts !== 'object' || Array.isArray(response.counts)) {
    errors.push('counts must be an object');
  } else {
    for (const field of ['paused', 'refused', 'disconnected']) {
      if (!Number.isInteger(response.counts[field]) || response.counts[field] < 0) {
        errors.push(`counts.${field} must be a non-negative integer`);
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    errors: [],
    normalized: Object.freeze({
      metric: 'dependency_autonomy',
      wave: response.wave,
      sampleId: response.sampleId,
      at: response.at,
      lessRealContact: response.lessRealContact,
      canRefuse: response.canRefuse,
      canPause: response.canPause,
      counts: Object.freeze({
        paused: response.counts.paused,
        refused: response.counts.refused,
        disconnected: response.counts.disconnected,
      }),
    }),
  };
}

/**
 * Summarise dependency_autonomy responses by wave (baseline / day30).
 * Ordinal means + observed counts only; no claim of "more autonomous".
 */
export function summarizeDependencyAutonomy(responses) {
  if (!Array.isArray(responses)) throw new TypeError('responses must be an array');
  const valid = [];
  for (const response of responses) {
    const checked = validateDependencyAutonomyResponse(response);
    if (!checked.ok) throw new RangeError(`invalid dependency_autonomy response: ${checked.errors.join('; ')}`);
    valid.push(checked.normalized);
  }
  const mean = (rows, pick) => (rows.length > 0 ? rows.reduce((sum, row) => sum + pick(row), 0) / rows.length : null);
  const byWave = {};
  for (const wave of ['baseline', 'day30']) {
    const rows = valid.filter((row) => row.wave === wave);
    byWave[wave] = Object.freeze({
      n: rows.length,
      lessRealContactMean: mean(rows, (row) => row.lessRealContact),
      canRefuseMean: mean(rows, (row) => row.canRefuse),
      canPauseMean: mean(rows, (row) => row.canPause),
      counts: Object.freeze({
        paused: rows.reduce((sum, row) => sum + row.counts.paused, 0),
        refused: rows.reduce((sum, row) => sum + row.counts.refused, 0),
        disconnected: rows.reduce((sum, row) => sum + row.counts.disconnected, 0),
      }),
    });
  }
  return Object.freeze({
    schema: X08_SAMPLING_VERSION,
    metric: 'dependency_autonomy',
    total: valid.length,
    byWave: Object.freeze(byWave),
    observationOnly: true,
    note: 'questionnaire self-report + audit counts; no data when n=0; never claim "more autonomous"',
  });
}

/**
 * One call to build all three X-08 packets from already-loaded rows. Missing
 * arrays are treated as empty (sampled=0), so no data is ever fabricated.
 */
export function buildX08SamplingBundle(input = {}, options = {}) {
  const rows = input && typeof input === 'object' ? input : {};
  const opts = options && typeof options === 'object' ? options : {};
  const seed = nonEmptyString(opts.seed) ? opts.seed : X08_DEFAULT_SEED;
  const autoWrite = buildAutoWriteReviewPacket(Array.isArray(rows.autoWriteRecords) ? rows.autoWriteRecords : [], {
    size: opts.autoWriteSize,
    seed: `${seed}:auto-write`,
  });
  const answered = buildAnsweredReviewPacket(Array.isArray(rows.answeredQuestions) ? rows.answeredQuestions : [], {
    size: opts.answeredSize,
    seed: `${seed}:answered`,
  });
  const selfRecall = buildSelfRecallBlindPacket(Array.isArray(rows.selfRecallSamples) ? rows.selfRecallSamples : [], {
    seed: `${seed}:self-recall`,
    batchSize: opts.selfRecallBatchSize,
    gistById: opts.gistById,
  });
  return Object.freeze({
    schema: X08_SAMPLING_VERSION,
    seed,
    autoWrite,
    answered,
    selfRecall,
  });
}
