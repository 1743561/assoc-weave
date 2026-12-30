#!/usr/bin/env node
/**
 * X-08 owner-review aggregator (human labels only; never fabricates data).
 *
 * Reads the blind-review packets produced by scripts/x08-sample.mjs and an
 * owner-authored labels JSON, validates that every label names a real
 * sampleId from the matching packet, and prints counts/rates only (no gist /
 * no herWords / no raw text). Optionally summarises an owner questionnaire
 * JSON via the pure X-08 dependency/autonomy schema.
 *
 * This script never writes the provider DB, never creates labels, and never
 * fills missing packets/labels. Missing input => zero reviewed / null rate.
 *
 * Usage:
 *   node scripts/x08-review.mjs --packets <dir> [--labels <labels.json>]
 *     [--questionnaire <questionnaire.json>] [--out <summary.json>]
 *
 * labels.json shape (all keys optional; arrays may be empty):
 *   {
 *     "autoWrite":  [{ "sampleId": "x08aw_...", "label": "accurate" }],
 *     "answered":   [{ "sampleId": "x08an_...", "label": "accurate" }],
 *     "selfRecall": [{ "sampleId": "x08_...",   "label": "confirmed" }]
 *   }
 * questionnaire.json: array of dependency_autonomy responses, or
 *   { "responses": [ ... ] } (see validateDependencyAutonomyResponse).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  X08_ANSWERED_LABELS,
  X08_AUTO_WRITE_LABELS,
  X08_SELF_RECALL_LABELS,
  X08_SAMPLING_VERSION,
  summarizeDependencyAutonomy,
  summarizeReviewLabels,
  summarizeSelfRecallReview,
} from '../src/services/x08-sampling.mjs';

export const X08_REVIEW_SCHEMA = 'x08-review.v1';

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function readPackets(packetsDir, warnings) {
  const names = {
    autoWrite: 'auto-write-packet.json',
    answered: 'answered-packet.json',
    selfRecall: 'self-recall-packet.json',
  };
  const packets = {};
  for (const [key, name] of Object.entries(names)) {
    const file = path.join(packetsDir, name);
    if (!existsSync(file)) {
      warnings.push(`packet missing: ${name}`);
      packets[key] = { items: [], sampled: 0 };
      continue;
    }
    const packet = readJson(file);
    packets[key] = {
      ...packet,
      items: Array.isArray(packet?.items) ? packet.items : [],
    };
  }
  return packets;
}

function validatePacketLabels(kind, labels, packetItems) {
  if (labels === undefined || labels === null) return [];
  if (!Array.isArray(labels)) throw new TypeError(`${kind} labels must be an array`);
  const ids = new Set(packetItems.map((item) => item?.sampleId).filter((id) => typeof id === 'string'));
  const seen = new Set();
  for (const row of labels) {
    if (!row || typeof row !== 'object') throw new TypeError(`${kind} label must be an object`);
    if (typeof row.sampleId !== 'string' || row.sampleId.length === 0) {
      throw new TypeError(`${kind} label requires sampleId`);
    }
    if (!ids.has(row.sampleId)) {
      throw new RangeError(`${kind} label sampleId is not in the packet: ${row.sampleId}`);
    }
    if (seen.has(row.sampleId)) {
      throw new RangeError(`${kind} duplicate sampleId: ${row.sampleId}`);
    }
    seen.add(row.sampleId);
  }
  return labels;
}

function cleanLabelRows(labels) {
  return labels.map((row) => ({ sampleId: row.sampleId, label: row.label }));
}

/**
 * Aggregate packets + owner labels + questionnaire. Pure aside from reading
 * the given packet files; returns counts only.
 */
export function runReview({ packetsDir, labels = {}, questionnaire = null } = {}) {
  if (typeof packetsDir !== 'string' || packetsDir.length === 0) {
    throw new TypeError('packetsDir is required');
  }
  const warnings = [];
  const packets = readPackets(packetsDir, warnings);
  const inputLabels = labels && typeof labels === 'object' ? labels : {};

  const autoWriteRows = validatePacketLabels(
    'autoWrite', inputLabels.autoWrite, packets.autoWrite.items,
  );
  const answeredRows = validatePacketLabels(
    'answered', inputLabels.answered, packets.answered.items,
  );
  const selfRecallRows = validatePacketLabels(
    'selfRecall', inputLabels.selfRecall, packets.selfRecall.items,
  );

  const autoWrite = summarizeReviewLabels(cleanLabelRows(autoWriteRows), X08_AUTO_WRITE_LABELS);
  const answered = summarizeReviewLabels(cleanLabelRows(answeredRows), X08_ANSWERED_LABELS);
  const selfRecall = summarizeSelfRecallReview(cleanLabelRows(selfRecallRows));

  let dependencyAutonomy = null;
  if (questionnaire !== null && questionnaire !== undefined) {
    const responses = Array.isArray(questionnaire)
      ? questionnaire
      : (Array.isArray(questionnaire?.responses) ? questionnaire.responses : null);
    if (responses === null) {
      throw new TypeError('questionnaire must be an array or { responses: [...] }');
    }
    dependencyAutonomy = summarizeDependencyAutonomy(responses);
  }

  const packetSummary = {
    autoWrite: { items: packets.autoWrite.items.length, sampled: packets.autoWrite.sampled ?? packets.autoWrite.items.length },
    answered: { items: packets.answered.items.length, sampled: packets.answered.sampled ?? packets.answered.items.length },
    selfRecall: { items: packets.selfRecall.items.length, count: packets.selfRecall.count ?? packets.selfRecall.items.length },
  };

  return Object.freeze({
    schema: X08_REVIEW_SCHEMA,
    samplingSchema: X08_SAMPLING_VERSION,
    packets: packetSummary,
    labels: {
      autoWrite: {
        counts: autoWrite.counts,
        total: autoWrite.total,
        reviewed: autoWrite.reviewed,
        reviewedRate: autoWrite.reviewedRate,
      },
      answered: {
        counts: answered.counts,
        total: answered.total,
        reviewed: answered.reviewed,
        reviewedRate: answered.reviewedRate,
      },
      selfRecall: {
        counts: selfRecall.counts,
        total: selfRecall.total,
        reviewed: selfRecall.reviewed,
        confirmedRate: selfRecall.confirmedRate,
        wilson95: selfRecall.wilson95,
      },
    },
    dependencyAutonomy,
    warnings: [...warnings],
    observationOnly: true,
    note: 'owner human labels / self-report questionnaire only; counts never replace raw packets; no labels invented',
  });
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`missing value for ${arg}`);
      return argv[i];
    };
    if (arg === '--packets') out.packetsDir = next();
    else if (arg === '--labels') out.labelsFile = next();
    else if (arg === '--questionnaire') out.questionnaireFile = next();
    else if (arg === '--out') out.outDir = next();
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  return out;
}

function usage() {
  return 'Usage: node scripts/x08-review.mjs --packets <dir> [--labels <labels.json>] '
    + '[--questionnaire <questionnaire.json>] [--out <summary.json>]';
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (!args.packetsDir) throw new Error('--packets <dir> is required');
  const labels = args.labelsFile ? readJson(args.labelsFile) : {};
  const questionnaire = args.questionnaireFile ? readJson(args.questionnaireFile) : null;
  const summary = runReview({ packetsDir: args.packetsDir, labels, questionnaire });
  const text = JSON.stringify(summary, null, 2);
  if (args.outDir) {
    const out = path.resolve(args.outDir);
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, `${text}\n`, 'utf8');
    process.stdout.write(`wrote review summary: ${out}\n`);
  } else {
    process.stdout.write(`${text}\n`);
  }
  return 0;
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`${String(error?.message || error)}\n`);
    process.exitCode = 1;
  }
}
