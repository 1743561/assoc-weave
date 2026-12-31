#!/usr/bin/env node
/**
 * X-08 diary pilot sampler CLI — read-only deterministic sample from REAL fish
 * diary markdown files (`~/.dsh-fish/diary/YYYY-MM-DD.md`).
 *
 * Reads only the given diary file(s); writes only the review packet + meta JSON
 * to --out (default: a temp directory outside the project). Diary paragraphs are
 * real memory texts but NOT associative-memory am_record: pilot only, does not close X-08.
 *
 * Usage:
 *   node scripts/x08-sample-diary.mjs [--diary <file-or-dir>] [--out <dir>]
 *     [--size 20] [--seed x08-diary-v1]
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildDiaryReviewPacket,
  parseDiaryText,
  X08_DIARY_PACKET_SCHEMA,
} from '../src/services/x08-diary-sampling.mjs';

const DATE_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.md$/i;

function parseArgs(argv) {
  const out = { diary: 'C:/Users/admin/.dsh-fish/diary', seed: 'x08-diary-v1', size: 20 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`missing value for ${arg}`);
      return argv[i];
    };
    if (arg === '--diary') out.diary = next();
    else if (arg === '--out') out.out = next();
    else if (arg === '--size') out.size = Number(next());
    else if (arg === '--seed') out.seed = next();
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  return out;
}

function diaryFilesOf(target) {
  const resolved = path.resolve(target);
  if (!existsSync(resolved)) throw new Error(`diary path not found: ${resolved}`);
  if (statSync(resolved).isFile()) return [resolved];
  return readdirSync(resolved)
    .filter((name) => DATE_FILE_RE.test(name))
    .sort()
    .map((name) => path.join(resolved, name));
}

export function sampleDiary(target, options = {}) {
  const files = diaryFilesOf(target);
  const items = [];
  const fileStats = [];
  for (const file of files) {
    const match = DATE_FILE_RE.exec(path.basename(file));
    const date = match ? match[1] : null;
    const text = readFileSync(file, 'utf8');
    const parsed = parseDiaryText(text, { date });
    for (const item of parsed) items.push(item);
    fileStats.push({ date, paragraphs: parsed.length, chars: parsed.reduce((sum, p) => sum + p.chars, 0) });
  }
  const packet = buildDiaryReviewPacket(items, {
    size: options.size ?? 20,
    seed: options.seed ?? 'x08-diary-v1',
  });
  const dates = fileStats.map((f) => f.date).filter(Boolean).sort();
  const stats = {
    files: fileStats.length,
    paragraphs: items.length,
    dateRange: dates.length > 0 ? { from: dates[0], to: dates[dates.length - 1] } : null,
    charsTotal: items.reduce((sum, item) => sum + item.chars, 0),
  };
  return { packet, stats, schema: X08_DIARY_PACKET_SCHEMA, target: path.resolve(target) };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/x08-sample-diary.mjs [--diary <file-or-dir>] [--out <dir>] [--size 20] [--seed <seed>]');
    process.exit(0);
  }
  const outDir = path.resolve(args.out ?? path.join(os.tmpdir(), 'opencode', 'x08-diary-packet'));
  const result = sampleDiary(args.diary, args);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, 'diary-packet.json'), JSON.stringify(result.packet, null, 2), 'utf8');
  writeFileSync(path.join(outDir, 'diary-meta.json'), JSON.stringify({
    schema: result.schema,
    source: result.target,
    openedReadOnly: true,
    stats: result.stats,
    seed: result.packet.seed,
    requestedSize: result.packet.requestedSize,
    eligible: result.packet.eligible,
    sampled: result.packet.sampled,
    labels: 'pending_owner_review — this runner never creates labels',
    note: result.packet.note,
  }, null, 2), 'utf8');
  console.log(JSON.stringify({
    out: outDir,
    source: result.target,
    stats: result.stats,
    requestedSize: result.packet.requestedSize,
    eligible: result.packet.eligible,
    sampled: result.packet.sampled,
    note: 'read-only real-diary pilot packet; owner labels not generated',
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  main();
}
