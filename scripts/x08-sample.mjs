#!/usr/bin/env node
/**
 * X-08 real-sampling runner — read-only sampling against an existing
 * associative-memory SQLite store (e.g. a deployed provider DB or an isolated copy).
 *
 * Opens the database with `readOnly: true`; never writes the DB, never
 * fabricates rows. Generates the three X-08 blind-review packets:
 *   - auto-write-packet.json   (default 20 auto-written curiosity records)
 *   - answered-packet.json     (default 10 answered questions)
 *   - self-recall-packet.json  (X-02 5%/10% deterministic sample, opKey stripped)
 * plus sampling-meta.json. Owner labels are a human step; no label is created here.
 *
 * Usage:
 *   node scripts/x08-sample.mjs --db <sqlite path> [--out <dir>] [--seed <seed>]
 *     [--rate 0.05] [--auto-write-size 20] [--answered-size 10] [--self-recall-batch-size 20]
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { sampleSelfRecallTouches } from '../src/services/self-recall-sampling.mjs';
import { X08_SAMPLING_VERSION, buildX08SamplingBundle } from '../src/services/x08-sampling.mjs';

function parseArgs(argv) {
  const out = { seed: 'x-08-study-v1', rate: 0.05, autoWriteSize: 20, answeredSize: 10, selfRecallBatchSize: 20 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`missing value for ${arg}`);
      return argv[i];
    };
    if (arg === '--db') out.db = next();
    else if (arg === '--out') out.out = next();
    else if (arg === '--seed') out.seed = next();
    else if (arg === '--rate') out.rate = Number(next());
    else if (arg === '--auto-write-size') out.autoWriteSize = Number(next());
    else if (arg === '--answered-size') out.answeredSize = Number(next());
    else if (arg === '--self-recall-batch-size') out.selfRecallBatchSize = Number(next());
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  return out;
}

function usage() {
  return 'Usage: node scripts/x08-sample.mjs --db <sqlite path> [--out <dir>] [--seed <seed>] '
    + '[--rate 0.05] [--auto-write-size 20] [--answered-size 10] [--self-recall-batch-size 20]';
}

export function sampleFromDatabase(dbPath, options = {}) {
  if (!existsSync(dbPath)) throw new Error(`database not found: ${dbPath}`);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const autoWriteRecords = db.prepare(
      "SELECT id, entry, kind, gist, her_words, confidence, state, curiosity_state, created_at "
      + "FROM am_record WHERE entry = 'curiosity' AND state NOT IN ('forgotten', 'retracted')",
    ).all().map((row) => ({
      id: row.id,
      entry: row.entry,
      kind: row.kind,
      gist: row.gist,
      herWords: row.her_words,
      confidence: row.confidence,
      state: row.state,
      curiosityState: row.curiosity_state,
      createdAt: row.created_at,
    }));
    const answeredQuestions = db.prepare(
      "SELECT id, text, her_words, state, updated_at FROM am_question WHERE state = 'answered'",
    ).all().map((row) => ({
      id: row.id,
      text: row.text,
      herWords: row.her_words,
      state: row.state,
      updatedAt: row.updated_at,
    }));
    const touches = db.prepare(
      'SELECT id, record_id, via, success, attestation, at, op_key, source_ref FROM am_touch ORDER BY id',
    ).all().map((row) => ({
      id: row.id,
      recordId: row.record_id,
      via: row.via,
      success: row.success === 1 || row.success === true,
      attestation: row.attestation,
      at: row.at,
      opKey: row.op_key,
      sourceRef: row.source_ref,
    }));
    const gistById = Object.fromEntries(autoWriteRecords.map((r) => [r.id, r.gist]));
    const selfRecall = sampleSelfRecallTouches(touches, {
      rate: options.rate ?? 0.05,
      seed: `${options.seed ?? 'x-08-study-v1'}:self-recall-helper`,
    });
    const bundle = buildX08SamplingBundle({
      autoWriteRecords,
      answeredQuestions,
      selfRecallSamples: selfRecall.samples,
    }, {
      seed: options.seed ?? 'x-08-study-v1',
      autoWriteSize: options.autoWriteSize ?? 20,
      answeredSize: options.answeredSize ?? 10,
      selfRecallBatchSize: options.selfRecallBatchSize ?? 20,
      gistById,
    });
    const meta = {
      schema: X08_SAMPLING_VERSION,
      db: path.resolve(dbPath),
      openedReadOnly: true,
      sourceRows: {
        curiosityRecords: autoWriteRecords.length,
        answeredQuestions: answeredQuestions.length,
        touches: touches.length,
      },
      selfRecall: {
        eligible: selfRecall.eligible,
        sampled: selfRecall.sampled,
        rate: selfRecall.rate,
        seed: selfRecall.seed,
      },
      counts: {
        autoWrite: { eligible: bundle.autoWrite.eligible, sampled: bundle.autoWrite.sampled },
        answered: { eligible: bundle.answered.eligible, sampled: bundle.answered.sampled },
        selfRecall: { sampled: bundle.selfRecall.count },
      },
      labels: 'pending_owner_review — this runner never creates labels or user-study data',
    };
    return { bundle, meta };
  } finally {
    db.close();
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.db) {
    console.log(usage());
    process.exit(args.help ? 0 : 2);
  }
  const outDir = path.resolve(args.out ?? path.join('.isolated', 'x-08', 'out'));
  const { bundle, meta } = sampleFromDatabase(args.db, args);
  mkdirSync(outDir, { recursive: true });
  const write = (name, value) => writeFileSync(path.join(outDir, name), JSON.stringify(value, null, 2), 'utf8');
  write('auto-write-packet.json', bundle.autoWrite);
  write('answered-packet.json', bundle.answered);
  write('self-recall-packet.json', bundle.selfRecall);
  write('sampling-meta.json', meta);
  console.log(JSON.stringify({
    out: outDir,
    countRows: meta.sourceRows,
    autoWrite: meta.counts.autoWrite,
    answered: meta.counts.answered,
    selfRecall: { ...meta.selfRecall, batchSampled: meta.counts.selfRecall.sampled },
    note: 'read-only sampling only; owner labels are not generated',
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  main();
}
