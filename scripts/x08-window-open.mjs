#!/usr/bin/env node
/**
 * X-08 short-window opener.
 *
 * x08-short-sample.mjs samples a trailing window and has no persistent
 * "open window" state. This small wrapper adds the missing entry: it opens a
 * prospective 7-day window starting now, takes one read-only baseline
 * snapshot via the existing sampleShortTerm(), and writes the packets plus a
 * window-state record (startAt/endAt/seed/status/file list).
 *
 * It never writes to the source databases and never creates labels or
 * questionnaire answers. Packet bodies contain real text: keep --out in the
 * owner's temporary directory, not in the repository.
 *
 * Usage:
 *   node scripts/x08-window-open.mjs --participant owner-001 \
 *     --out <owner-temp-dir> --state <records/.../window-state.json> \
 *     [--seed x08-short-v1] [--window-days 7] [--size 20] [--now <ISO>]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { sampleShortTerm } from './x08-short-sample.mjs';

export const X08_WINDOW_STATE_SCHEMA = 'x08-window.v1';

function help() {
  return [
    'Usage: node scripts/x08-window-open.mjs --participant <code> [--out <dir>] [--state <file>]',
    '       [--window-days 7] [--size 20] [--seed x08-short-v1] [--now <ISO>]',
    '       [--fm-db <path>] [--harness-db <path>] [--diary-dir <path>]',
    '       [--skip-fm] [--skip-harness] [--skip-diary]',
    'Writes a window-state JSON (startAt/endAt/status/seed) and a read-only baseline snapshot.',
  ].join('\n');
}

function parseArgs(argv) {
  const out = {
    windowDays: 7,
    size: 20,
    seed: 'x08-short-v1',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`missing value for ${arg}`);
      return argv[i];
    };
    if (arg === '--participant') out.participant = next();
    else if (arg === '--out') out.out = next();
    else if (arg === '--state') out.state = next();
    else if (arg === '--window-days') out.windowDays = Number(next());
    else if (arg === '--size') out.size = Number(next());
    else if (arg === '--seed') out.seed = next();
    else if (arg === '--now') out.now = next();
    else if (arg === '--fm-db') out.fmDb = next();
    else if (arg === '--harness-db') out.harnessDb = next();
    else if (arg === '--diary-dir') out.diaryDir = next();
    else if (arg === '--skip-fm') out.skipFm = true;
    else if (arg === '--skip-harness') out.skipHarness = true;
    else if (arg === '--skip-diary') out.skipDiary = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return out;
}

function summaryOf(meta) {
  return {
    source: meta.source,
    openedReadOnly: meta.openedReadOnly,
    windowDays: meta.windowDays,
    anchor: meta.anchorIso ?? meta.anchorDate ?? null,
    cutoff: meta.cutoffIso ?? meta.cutoffDate ?? null,
    allRows: meta.allRows ?? meta.allParagraphs ?? null,
    window: meta.window,
    eligible: meta.eligible,
    sampled: meta.sampled,
    requestedSize: meta.requestedSize,
  };
}

export function openWindow(options) {
  const participant = options.participant;
  if (typeof participant !== 'string' || !/^[A-Za-z0-9._-]+$/.test(participant)) {
    throw new TypeError('--participant is required (ASCII local code, e.g. owner-001)');
  }
  const windowDays = options.windowDays ?? 7;
  if (!Number.isInteger(windowDays) || windowDays <= 0) throw new RangeError('windowDays must be a positive integer');
  const now = options.now === undefined ? new Date() : new Date(options.now);
  if (Number.isNaN(now.getTime())) throw new TypeError('now must be a valid date/time');
  const startAt = now.toISOString();
  const endAt = new Date(now.getTime() + windowDays * 24 * 60 * 60 * 1000).toISOString();
  const seed = options.seed ?? 'x08-short-v1';
  const outDir = path.resolve(
    options.out ?? path.join(os.tmpdir(), 'opencode', `x08-window-${participant}-${startAt.replace(/[-:.]/g, '')}`),
  );
  mkdirSync(outDir, { recursive: true });

  const result = sampleShortTerm({
    windowDays,
    size: options.size ?? 20,
    seed,
    anchorIso: startAt,
    ...(options.fmDb ? { fmDb: options.fmDb } : {}),
    ...(options.harnessDb ? { harnessDb: options.harnessDb } : {}),
    ...(options.diaryDir ? { diaryDir: options.diaryDir } : {}),
    ...(options.skipFm ? { skipFm: true } : {}),
    ...(options.skipHarness ? { skipHarness: true } : {}),
    ...(options.skipDiary ? { skipDiary: true } : {}),
  });

  const fileNames = {
    fm: 'short-fm-auto-write-packet.json',
    harness: 'short-harness-native-packet.json',
    diary: 'short-diary-packet.json',
  };
  const files = [];
  for (const key of Object.keys(fileNames)) {
    if (!result.sources[key]) continue;
    const name = fileNames[key];
    writeFileSync(path.join(outDir, name), JSON.stringify(result.sources[key].packet, null, 2), 'utf8');
    files.push(name);
  }
  const meta = { schema: result.schema, windowDays, seed, sources: result.sources };
  writeFileSync(path.join(outDir, 'short-sampling-meta.json'), JSON.stringify(meta, null, 2), 'utf8');
  files.push('short-sampling-meta.json');

  const sourceSummary = {};
  for (const key of Object.keys(result.sources)) sourceSummary[key] = summaryOf(result.sources[key].meta);

  const state = {
    schema: X08_WINDOW_STATE_SCHEMA,
    windowId: `x08w_${participant}_${startAt.replace(/[-:.]/g, '')}`,
    participant_code: participant,
    status: 'open',
    openedAt: startAt,
    startAt,
    endAt,
    windowDays,
    seed,
    anchorMode: 'current-snapshot-at-startAt',
    anchor: startAt,
    snapshot: {
      takenAt: startAt,
      outDir,
      files,
      sources: sourceSummary,
      labels: 'pending_owner_review — no labels generated',
    },
    note: 'Read-only baseline snapshot at open; no answers, labels or T+7 data fabricated. Close/review at endAt.',
  };
  const statePath = options.state ? path.resolve(options.state) : path.join(outDir, 'window-state.json');
  mkdirSync(path.dirname(statePath), { recursive: true });
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  return { state, statePath, outDir };
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(`${help()}\n`);
    return 0;
  }
  const opened = openWindow(args);
  process.stdout.write(`${JSON.stringify({
    windowId: opened.state.windowId,
    participant_code: opened.state.participant_code,
    startAt: opened.state.startAt,
    endAt: opened.state.endAt,
    seed: opened.state.seed,
    status: opened.state.status,
    out: opened.outDir,
    state: opened.statePath,
    sources: opened.state.snapshot.sources,
  }, null, 2)}\n`);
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
