#!/usr/bin/env node
/**
 * M2-04 settings/audit UI — confirmation mode on a safe snapshot of the real
 * associative-memory SQLite DB.
 *
 * The real database is NEVER opened for writing: its files (sqlite/wal/shm)
 * are copied byte-for-byte into a temp snapshot (default under
 * %TEMP%/opencode/m2-04-confirm-snapshot) and the owner UI server runs on that
 * snapshot only. The token comes from M2_04_SETTINGS_TOKEN or --token and is
 * never generated/printed/stored here.
 *
 * Usage:
 *   $env:M2_04_SETTINGS_TOKEN='<your token>'
 *   node scripts/m2-04-settings-confirm.mjs [--source <db>] [--snapshot <path>]
 *     [--port 64321] [--host 127.0.0.1]
 * Then open <printed base>/?token=<your token> in a browser.
 */
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createSettingsUiServer } from '../src/ui/settings-server.mjs';

export const DEFAULT_REAL_FM_DB = 'C:/Users/admin/.dsh-associative-memory/associative-memory.sqlite';
export const DEFAULT_SNAPSHOT_DIR = path.join(os.tmpdir(), 'opencode', 'm2-04-confirm-snapshot');

/**
 * Copy the source SQLite files into a fresh temp snapshot (source untouched).
 * Returns { snapshotPath, copied, sourceBytes }.
 */
export function prepareConfirmSnapshot(sourcePath, snapshotPath) {
  const src = path.resolve(sourcePath);
  const dst = path.resolve(snapshotPath);
  if (!existsSync(src)) throw new Error(`source database not found: ${src}`);
  if (src === dst) throw new Error('snapshot path must differ from source database path');
  mkdirSync(path.dirname(dst), { recursive: true });
  // Start clean so a stale snapshot never mixes old data with the new copy.
  for (const suffix of ['', '-wal', '-shm']) {
    try { rmSync(`${dst}${suffix}`, { force: true }); } catch { /* best effort */ }
  }
  const copied = [];
  let sourceBytes = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    const from = `${src}${suffix}`;
    if (!existsSync(from)) continue;
    const to = `${dst}${suffix}`;
    copyFileSync(from, to);
    const size = statSync(to).size;
    copied.push({ suffix: suffix || 'main', bytes: size });
    if (!suffix) sourceBytes = size;
  }
  return { snapshotPath: dst, copied, sourceBytes };
}

export async function startConfirmServer({
  sourcePath = DEFAULT_REAL_FM_DB,
  snapshotPath = path.join(DEFAULT_SNAPSHOT_DIR, 'associative-memory-preview.sqlite'),
  port = 64321,
  host = '127.0.0.1',
  token,
  allowNonLoopback = false,
  now,
} = {}) {
  if (typeof token !== 'string' || token.trim().length === 0) {
    throw new Error('owner token is required via M2_04_SETTINGS_TOKEN or --token');
  }
  const snapshot = prepareConfirmSnapshot(sourcePath, snapshotPath);
  const ui = await createSettingsUiServer({
    databasePath: snapshot.snapshotPath,
    port,
    host,
    token,
    allowNonLoopback,
    seedDemo: false,
    ...(typeof now === 'function' ? { now } : {}),
  });
  return { ui, snapshot };
}

function parseArgs(argv) {
  const out = { port: 64321, host: '127.0.0.1', sourcePath: DEFAULT_REAL_FM_DB, snapshotPath: path.join(DEFAULT_SNAPSHOT_DIR, 'associative-memory-preview.sqlite') };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`missing value for ${arg}`);
      return argv[i];
    };
    if (arg === '--source') out.sourcePath = next();
    else if (arg === '--snapshot') out.snapshotPath = next();
    else if (arg === '--port') out.port = Number(next());
    else if (arg === '--host') out.host = next();
    else if (arg === '--token') out.token = next();
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  return out;
}

function usage() {
  return 'Usage: set M2_04_SETTINGS_TOKEN or pass --token <owner token>; '
    + 'node scripts/m2-04-settings-confirm.mjs [--source <db>] [--snapshot <path>] [--port 64321] [--host 127.0.0.1]\n'
    + 'Copies the source DB to a temp snapshot and serves the owner settings/audit UI on the snapshot only.';
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const envToken = typeof process.env.M2_04_SETTINGS_TOKEN === 'string' ? process.env.M2_04_SETTINGS_TOKEN : '';
  const token = args.token ?? (envToken.trim().length > 0 ? envToken : undefined);
  if (token === undefined || token.trim().length === 0) {
    process.stderr.write('M2-04 confirm UI: set M2_04_SETTINGS_TOKEN or pass --token <owner token>.\n');
    process.exitCode = 2;
    return 2;
  }
  const { ui, snapshot } = await startConfirmServer({
    sourcePath: args.sourcePath,
    snapshotPath: args.snapshotPath,
    port: args.port,
    host: args.host,
    token,
  });
  process.stdout.write(
    `[m2-04-confirm] base: ${ui.baseUrl}/\n`
    + `[m2-04-confirm] snapshot: ${snapshot.snapshotPath} (copied files: ${snapshot.copied.map((x) => `${x.suffix}:${x.bytes}`).join(', ')})\n`
    + '[m2-04-confirm] real source DB was not opened for writing; writes go to the temp snapshot only.\n'
    + '[m2-04-confirm] owner token: supplied by caller (never printed/stored). Open <base>/?token=<your token>.\n'
    + '[m2-04-confirm] press Ctrl+C to stop.\n',
  );
  const shutdown = async () => {
    try { await ui.close(); } catch { /* best effort */ }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return { ui, snapshot };
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`[m2-04-confirm] ${String(error?.message || error)}\n`);
    process.exitCode = 1;
  });
}
