#!/usr/bin/env node
/**
 * X-08 pilot sampler CLI — read-only sample of the REAL harness native memory
 * store (`~/.dsh/memory/memory.db`, table `memories`).
 *
 * Opens SQLite with `readOnly: true`; never writes the DB. Writes only the
 * review packet + meta JSON to --out (default: a temp directory outside the
 * project). This is a real-data pilot for the owner's blind review; it is NOT
 * associative-memory am_record and does not close X-08.
 *
 * Usage:
 *   node scripts/x08-sample-harness.mjs [--db <path>] [--out <dir>] [--size 20]
 *     [--seed x08-harness-v1] [--no-evidence]
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildHarnessNativeMemoryPacket, X08_HARNESS_PACKET_SCHEMA } from '../src/services/x08-harness-sampling.mjs';

function parseArgs(argv) {
  const out = { db: 'C:/Users/admin/.dsh/memory/memory.db', seed: 'x08-harness-v1', size: 20, includeEvidence: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`missing value for ${arg}`);
      return argv[i];
    };
    if (arg === '--db') out.db = next();
    else if (arg === '--out') out.out = next();
    else if (arg === '--size') out.size = Number(next());
    else if (arg === '--seed') out.seed = next();
    else if (arg === '--no-evidence') out.includeEvidence = false;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  return out;
}

export function sampleHarnessMemory(dbPath, options = {}) {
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
    const packet = buildHarnessNativeMemoryPacket(rows, {
      size: options.size ?? 20,
      seed: options.seed ?? 'x08-harness-v1',
      includeEvidence: options.includeEvidence !== false,
    });
    const stats = {
      totalRows: rows.length,
      activeRows: rows.filter((r) => r.status === 'active').length,
      byKind: rows.reduce((acc, r) => { const k = r.kind ?? 'unknown'; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {}),
      byScope: rows.reduce((acc, r) => { const k = r.scope ?? 'unknown'; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {}),
      readPositive: rows.filter((r) => Number(r.readCount) > 0 || Number(r.accessCount) > 0).length,
    };
    return { packet, stats, schema: X08_HARNESS_PACKET_SCHEMA, db: path.resolve(dbPath) };
  } finally {
    db.close();
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/x08-sample-harness.mjs [--db <path>] [--out <dir>] [--size 20] [--seed <seed>] [--no-evidence]');
    process.exit(0);
  }
  const outDir = path.resolve(args.out ?? path.join(os.tmpdir(), 'opencode', 'x08-harness-packet'));
  const result = sampleHarnessMemory(args.db, args);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, 'harness-native-packet.json'), JSON.stringify(result.packet, null, 2), 'utf8');
  writeFileSync(path.join(outDir, 'harness-native-meta.json'), JSON.stringify({
    schema: result.schema,
    db: result.db,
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
    db: result.db,
    stats: result.stats,
    requestedSize: result.packet.requestedSize,
    eligible: result.packet.eligible,
    sampled: result.packet.sampled,
    note: 'read-only real-harness pilot packet; owner labels not generated',
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  main();
}
