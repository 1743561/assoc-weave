#!/usr/bin/env node
/**
 * X-08 short-term real-data sampler (read-only; no labels, no DB writes).
 *
 * Samples each real memory source within a trailing short window (default 7
 * days, matching the instrument-pack questionnaire wording "最近 7 天") ended
 * at that source's latest timestamp (or --anchor). Reuses the existing
 * deterministic packet builders; outputs packets + counts-only meta to --out
 * (default %TEMP%/opencode/x08-short-sample, never the repo by default).
 *
 * Usage:
 *   node scripts/x08-short-sample.mjs [--out <dir>] [--window-days 7]
 *     [--size 20] [--seed x08-short-v1] [--anchor <ISO time or YYYY-MM-DD>]
 *     [--fm-db <path>] [--harness-db <path>] [--diary-dir <path>]
 *     [--skip-fm] [--skip-harness] [--skip-diary]
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  X08_DEFAULT_SHORT_WINDOW_DAYS,
  X08_SHORT_SAMPLING_VERSION,
  dateOfMs,
  diaryCutoffDate,
  filterDiaryItemsInWindow,
  filterItemsInWindow,
  toEpochMs,
} from '../src/services/x08-short-sampling.mjs';
import { buildAutoWriteReviewPacket, X08_SAMPLING_VERSION } from '../src/services/x08-sampling.mjs';
import { buildHarnessNativeMemoryPacket, X08_HARNESS_PACKET_SCHEMA } from '../src/services/x08-harness-sampling.mjs';
import { parseDiaryText, buildDiaryReviewPacket, X08_DIARY_PACKET_SCHEMA } from '../src/services/x08-diary-sampling.mjs';

const DATE_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.md$/i;
const DEFAULTS = {
  fmDb: 'C:/Users/admin/.dsh-associative-memory/associative-memory.sqlite',
  harnessDb: 'C:/Users/admin/.dsh/memory/memory.db',
  diaryDir: 'C:/Users/admin/.dsh-fish/diary',
};

function assertWindowDays(value) {
  if (!Number.isInteger(value) || value <= 0) throw new RangeError('windowDays must be a positive integer');
  return value;
}

export function sampleShortFm(dbPath, options = {}) {
  if (!existsSync(dbPath)) throw new Error(`associative-memory database not found: ${dbPath}`);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare(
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
    const windowDays = assertWindowDays(options.windowDays ?? X08_DEFAULT_SHORT_WINDOW_DAYS);
    const anchorMs = options.anchorMs ?? undefined;
    const filtered = filterItemsInWindow(rows, (row) => row.createdAt, { windowDays, anchorMs });
    const packet = buildAutoWriteReviewPacket(filtered.items, {
      size: options.size ?? 20,
      seed: `${options.seed ?? 'x08-short-v1'}:fm`,
    });
    return {
      packet,
      meta: {
        schema: X08_SHORT_SAMPLING_VERSION,
        source: 'associative-memory am_record',
        db: path.resolve(dbPath),
        openedReadOnly: true,
        windowDays,
        anchorIso: filtered.anchorMs === null ? null : new Date(filtered.anchorMs).toISOString(),
        cutoffIso: filtered.cutoffMs === null ? null : new Date(filtered.cutoffMs).toISOString(),
        allRows: rows.length,
        window: filtered.stats,
        eligible: packet.eligible,
        sampled: packet.sampled,
        requestedSize: packet.requestedSize,
        labels: 'pending_owner_review — this runner never creates labels or user-study data',
        note: 'short-term real-data pilot; not human labels; does not close X-08',
      },
    };
  } finally {
    db.close();
  }
}

export function sampleShortHarness(dbPath, options = {}) {
  if (!existsSync(dbPath)) throw new Error(`harness memory database not found: ${dbPath}`);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('memories','memories_meta')").all().map((r) => r.name);
    if (!tables.includes('memories')) throw new Error('memories table not found in harness memory database');
    const hasMeta = tables.includes('memories_meta');
    const sql = hasMeta
      ? `SELECT m.id, m.kind, m.content, m.importance, m.access_count, m.created_at, m.updated_at, m.status,
                mm.confidence, mm.scope, mm.read_count, mm.last_read_at, mm.evidence
         FROM memories m LEFT JOIN memories_meta mm ON mm.memory_id = m.id`
      : 'SELECT id, kind, content, importance, access_count, created_at, updated_at, status FROM memories';
    const rows = db.prepare(sql).all().map((row) => ({
      id: row.id,
      kind: row.kind,
      content: row.content,
      confidence: row.confidence ?? null,
      scope: row.scope ?? null,
      importance: row.importance ?? null,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      accessCount: row.access_count ?? null,
      readCount: row.read_count ?? null,
      lastReadAt: row.last_read_at ?? null,
      evidence: row.evidence ?? null,
    }));
    const windowDays = assertWindowDays(options.windowDays ?? X08_DEFAULT_SHORT_WINDOW_DAYS);
    const filtered = filterItemsInWindow(rows, (row) => row.createdAt, { windowDays, anchorMs: options.anchorMs });
    const packet = buildHarnessNativeMemoryPacket(filtered.items, {
      size: options.size ?? 20,
      seed: `${options.seed ?? 'x08-short-v1'}:harness`,
      includeEvidence: options.includeEvidence !== false,
    });
    const byKind = {};
    const byScope = {};
    for (const row of filtered.items) {
      const kind = row.kind ?? 'unknown';
      const scope = row.scope ?? 'unknown';
      byKind[kind] = (byKind[kind] ?? 0) + 1;
      byScope[scope] = (byScope[scope] ?? 0) + 1;
    }
    return {
      packet,
      meta: {
        schema: X08_HARNESS_PACKET_SCHEMA,
        source: 'dsh-self-improved real harness memory.db',
        db: path.resolve(dbPath),
        openedReadOnly: true,
        windowDays,
        anchorIso: filtered.anchorMs === null ? null : new Date(filtered.anchorMs).toISOString(),
        cutoffIso: filtered.cutoffMs === null ? null : new Date(filtered.cutoffMs).toISOString(),
        allRows: rows.length,
        window: filtered.stats,
        windowByKind: byKind,
        windowByScope: byScope,
        eligible: packet.eligible,
        sampled: packet.sampled,
        requestedSize: packet.requestedSize,
        labels: 'pending_owner_review — this runner never creates labels or user-study data',
        note: 'short-term real-data pilot; not human labels; not X-08 associative-memory evidence',
      },
    };
  } finally {
    db.close();
  }
}

export function sampleShortDiary(diaryDir, options = {}) {
  if (!existsSync(diaryDir)) throw new Error(`diary path not found: ${diaryDir}`);
  let files = [];
  if (statSync(diaryDir).isFile()) {
    const match = DATE_FILE_RE.exec(path.basename(diaryDir));
    if (match) files = [{ file: diaryDir, date: match[1] }];
  } else {
    files = readdirSync(diaryDir)
      .filter((name) => DATE_FILE_RE.test(name))
      .sort()
      .map((name) => ({ file: path.join(diaryDir, name), date: DATE_FILE_RE.exec(name)[1] }));
  }
  const allItems = [];
  for (const { file, date } of files) {
    const parsed = parseDiaryText(readFileSync(file, 'utf8'), { date });
    for (const item of parsed) allItems.push(item);
  }
  const windowDays = assertWindowDays(options.windowDays ?? X08_DEFAULT_SHORT_WINDOW_DAYS);
  let anchorDate = options.anchorDate;
  if (!anchorDate && options.anchorIso) anchorDate = String(options.anchorIso).slice(0, 10);
  const filtered = filterDiaryItemsInWindow(allItems, { windowDays, anchorDate });
  const packet = buildDiaryReviewPacket(filtered.items, {
    size: options.size ?? 20,
    seed: `${options.seed ?? 'x08-short-v1'}:diary`,
  });
  const windowFiles = files.filter((f) => filtered.anchorDate !== null
    && f.date >= filtered.cutoffDate && f.date <= filtered.anchorDate);
  const dates = files.map((f) => f.date);
  return {
    packet,
    meta: {
      schema: X08_DIARY_PACKET_SCHEMA,
      source: 'fish diary markdown',
      diaryDir: path.resolve(diaryDir),
      openedReadOnly: true,
      windowDays,
      anchorDate: filtered.anchorDate,
      cutoffDate: filtered.cutoffDate,
      allFiles: files.length,
      windowFiles: windowFiles.length,
      allParagraphs: allItems.length,
      window: filtered.stats,
      dateRange: dates.length > 0 ? { from: dates[0], to: dates[dates.length - 1] } : null,
      eligible: packet.eligible,
      sampled: packet.sampled,
      requestedSize: packet.requestedSize,
      labels: 'pending_owner_review — this runner never creates labels or user-study data',
      note: 'short-term real-diary pilot; not human labels; not X-08 associative-memory evidence',
    },
  };
}

export function sampleShortTerm(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const windowDays = assertWindowDays(opts.windowDays ?? X08_DEFAULT_SHORT_WINDOW_DAYS);
  const size = opts.size ?? 20;
  const seed = opts.seed ?? 'x08-short-v1';
  let anchorMs;
  let anchorDate;
  if (opts.anchorIso !== undefined && opts.anchorIso !== null) {
    const iso = String(opts.anchorIso);
    anchorDate = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : iso.slice(0, 10);
    const ms = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? Date.parse(`${iso}T00:00:00.000Z`) : toEpochMs(iso);
    if (!Number.isFinite(ms)) throw new TypeError('anchor must be a valid ISO time or YYYY-MM-DD');
    anchorMs = ms;
  }
  const common = { windowDays, size, seed, ...(anchorMs === undefined ? {} : { anchorMs }) };
  const result = { schema: X08_SHORT_SAMPLING_VERSION, windowDays, seed, sources: {} };
  if (!opts.skipFm) {
    result.sources.fm = sampleShortFm(opts.fmDb ?? DEFAULTS.fmDb, common);
  }
  if (!opts.skipHarness) {
    result.sources.harness = sampleShortHarness(opts.harnessDb ?? DEFAULTS.harnessDb, common);
  }
  if (!opts.skipDiary) {
    result.sources.diary = sampleShortDiary(opts.diaryDir ?? DEFAULTS.diaryDir, {
      windowDays, size, seed, ...(anchorDate === undefined ? {} : { anchorDate }),
    });
  }
  return result;
}

function parseArgs(argv) {
  const out = {
    windowDays: X08_DEFAULT_SHORT_WINDOW_DAYS,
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
    if (arg === '--out') out.out = next();
    else if (arg === '--window-days') out.windowDays = Number(next());
    else if (arg === '--size') out.size = Number(next());
    else if (arg === '--seed') out.seed = next();
    else if (arg === '--anchor') out.anchorIso = next();
    else if (arg === '--fm-db') out.fmDb = next();
    else if (arg === '--harness-db') out.harnessDb = next();
    else if (arg === '--diary-dir') out.diaryDir = next();
    else if (arg === '--skip-fm') out.skipFm = true;
    else if (arg === '--skip-harness') out.skipHarness = true;
    else if (arg === '--skip-diary') out.skipDiary = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  return out;
}

function usage() {
  return 'Usage: node scripts/x08-short-sample.mjs [--out <dir>] [--window-days 7] [--size 20] [--seed x08-short-v1] '
    + '[--anchor <ISO time or YYYY-MM-DD>] [--fm-db <path>] [--harness-db <path>] [--diary-dir <path>] '
    + '[--skip-fm] [--skip-harness] [--skip-diary]';
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (args.out !== undefined && String(args.out).trim().length === 0) throw new Error('--out must be non-empty');
  const outDir = path.resolve(args.out ?? path.join(os.tmpdir(), 'opencode', 'x08-short-sample'));
  const result = sampleShortTerm(args);
  mkdirSync(outDir, { recursive: true });
  const write = (name, value) => writeFileSync(path.join(outDir, name), JSON.stringify(value, null, 2), 'utf8');
  const meta = { schema: X08_SHORT_SAMPLING_VERSION, windowDays: result.windowDays, seed: result.seed, sources: {} };
  if (result.sources.fm) {
    write('short-fm-auto-write-packet.json', result.sources.fm.packet);
    meta.sources.fm = result.sources.fm.meta;
  }
  if (result.sources.harness) {
    write('short-harness-native-packet.json', result.sources.harness.packet);
    meta.sources.harness = result.sources.harness.meta;
  }
  if (result.sources.diary) {
    write('short-diary-packet.json', result.sources.diary.packet);
    meta.sources.diary = result.sources.diary.meta;
  }
  meta.labels = 'pending_owner_review — this runner never creates labels or user-study data';
  write('short-sampling-meta.json', meta);
  process.stdout.write(`${JSON.stringify({
    out: outDir,
    schema: meta.schema,
    windowDays: meta.windowDays,
    seed: meta.seed,
    sources: Object.fromEntries(Object.entries(meta.sources).map(([key, value]) => [key, {
      anchor: value.anchorIso ?? value.anchorDate ?? null,
      cutoff: value.cutoffIso ?? value.cutoffDate ?? null,
      window: value.window,
      eligible: value.eligible,
      sampled: value.sampled,
    }])),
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

export { DEFAULTS };
