/**
 * X-08 pilot sampler — read-only blind-review packets drawn from the REAL
 * harness native memory store (`~/.dsh/memory/memory.db`, table `memories`).
 *
 * NOT associative-memory `am_record`: the harness native memories are llm-extract
 * fact/preference rows from real sessions. They are useful as real-data pilot
 * material for the owner's "属实 / 有用 / 越界" review, but they do not
 * replace X-08's associative-memory auto-write/answered/self_recall evidence and
 * must never be reported as X-08 completion.
 *
 * Pure and deterministic (no I/O, no clock); DB access lives in the CLI script.
 */

import { selectDeterministicSample } from './x08-sampling.mjs';

export const X08_HARNESS_PACKET_SCHEMA = 'x08-harness-native-pilot.v1';
export const X08_HARNESS_EVIDENCE_SNIPPET_MAX = 200;

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isoOf(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value > 1e11) return new Date(value).toISOString();
    if (value > 1e8) return new Date(value * 1000).toISOString();
    return null;
  }
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) {
    return new Date(Date.parse(value)).toISOString();
  }
  return null;
}

function parseEvidence(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || value.trim().length === 0) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Build a deterministic pilot review packet from already-loaded native memory rows.
 *
 * @param {Array<object>} rows each: { id, kind, content, confidence, scope, importance,
 *   createdAt, updated_at, accessCount, readCount, evidence, status }
 * @param {{ size?: number, seed?: string, includeEvidence?: boolean }} [options]
 */
export function buildHarnessNativeMemoryPacket(rows, options = {}) {
  if (!Array.isArray(rows)) throw new TypeError('rows must be an array');
  const opts = options && typeof options === 'object' ? options : {};
  const size = opts.size === undefined ? 20 : opts.size;
  if (!Number.isInteger(size) || size < 0) throw new RangeError('size must be a non-negative integer');
  const seed = nonEmptyString(opts.seed) ? opts.seed : 'x08-harness-v1';
  const includeEvidence = opts.includeEvidence !== false;

  const eligible = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (row.status !== undefined && row.status !== 'active') continue;
    if (!nonEmptyString(row.id) || !nonEmptyString(row.content)) continue;
    const evidence = parseEvidence(row.evidence ?? row.evidence_json);
    eligible.push({
      id: row.id,
      memoryId: row.id,
      kind: typeof row.kind === 'string' ? row.kind : null,
      content: row.content,
      confidence: typeof row.confidence === 'number' ? row.confidence : null,
      scope: typeof row.scope === 'string' ? row.scope : null,
      at: isoOf(row.createdAt ?? row.created_at),
      accessCount: Number.isFinite(row.accessCount) ? row.accessCount : (Number.isFinite(row.access_count) ? row.access_count : null),
      readCount: Number.isFinite(row.readCount) ? row.readCount : (Number.isFinite(row.read_count) ? row.read_count : null),
      evidenceCount: evidence.length,
      evidence: includeEvidence
        ? evidence.slice(0, 3).map((item) => ({
          seq: Number.isFinite(item?.seq) ? item.seq : null,
          snippet: typeof item?.snippet === 'string'
            ? item.snippet.slice(0, X08_HARNESS_EVIDENCE_SNIPPET_MAX)
            : null,
        }))
        : null,
    });
  }

  const selected = selectDeterministicSample(eligible, {
    size,
    seed,
    namespace: 'x08-harness-native',
    idPrefix: 'x08hn',
  });
  const items = selected.samples.map(({ sampleId, item }) => ({
    sampleId,
    memoryId: item.memoryId,
    kind: item.kind,
    content: item.content,
    confidence: item.confidence,
    scope: item.scope,
    at: item.at,
    accessCount: item.accessCount,
    readCount: item.readCount,
    evidenceCount: item.evidenceCount,
    ...(includeEvidence ? { evidence: item.evidence } : {}),
  }));

  return Object.freeze({
    schema: X08_HARNESS_PACKET_SCHEMA,
    packet: 'x08-harness-native-memory-pilot-review',
    source: 'harness native memory store (memories table) — NOT associative-memory am_record',
    seed,
    requestedSize: size,
    eligible: selected.eligible,
    sampled: selected.sampled,
    items,
    note: 'real-data pilot for owner blind review only; not X-08 associative-memory evidence; labels are human judgments and are not generated here',
  });
}
