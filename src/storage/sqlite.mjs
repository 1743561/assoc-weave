// M1-01: local SQLite schema bootstrap for the fish memory provider.
// Scope is deliberately only openDb / applyMigrations / closeDb: no repository,
// queries, transactions or business rules live here.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MIGRATIONS_DIR = path.resolve(HERE, '..', '..', 'migrations');
const MIGRATION_FILE = /^(\d+)_[A-Za-z0-9_-]+\.sql$/;
const BUSY_TIMEOUT_MS = 5000;

const LEDGER_SQL = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
)`;

function checksumOf(sql) {
  return createHash('sha256').update(sql).digest('hex');
}

function loadMigrations(migrationsDir) {
  const entries = readdirSync(migrationsDir, { withFileTypes: true });
  const migrations = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = MIGRATION_FILE.exec(entry.name);
    if (!match) continue;
    const version = Number(match[1]);
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new Error(`invalid migration version in ${entry.name}`);
    }
    const sql = readFileSync(path.join(migrationsDir, entry.name), 'utf8').replace(/\r\n?/g, '\n');
    migrations.push({ version, name: entry.name, sql, checksum: checksumOf(sql) });
  }
  migrations.sort((a, b) => a.version - b.version);
  for (let index = 1; index < migrations.length; index += 1) {
    if (migrations[index].version === migrations[index - 1].version) {
      throw new Error(`duplicate migration version ${migrations[index].version}`);
    }
  }
  return migrations;
}

/**
 * Open a provider-owned SQLite database and set the connection invariants
 * from architecture v1.1: WAL, foreign keys ON, 5s busy timeout.
 * @param {string} filename
 * @returns {DatabaseSync}
 */
export function openDb(filename) {
  if (typeof filename !== 'string' || filename.length === 0) {
    throw new TypeError('openDb requires a non-empty database path');
  }
  const db = new DatabaseSync(filename);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/**
 * Apply every not-yet-recorded migration in version order. Each migration and
 * its schema_migrations row commit atomically; a failure rolls back that
 * migration completely and leaves it eligible for a retry. Calling this again
 * at the same version is a no-op. The optional migrationsDir is for migration
 * drill tests only; production callers use the bundled migrations directory.
 * @param {DatabaseSync} db
 * @param {{ migrationsDir?: string }} [options]
 * @returns {{ applied: number[], schemaVersion: number }}
 */
export function applyMigrations(db, options = {}) {
  const migrationsDir = options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
  const migrations = loadMigrations(migrationsDir);
  db.exec(LEDGER_SQL);

  const applied = [];
  for (const migration of migrations) {
    db.exec('BEGIN IMMEDIATE');
    try {
      // Re-read under the write lock so two connections cannot both apply v1.
      const existing = db
        .prepare('SELECT checksum FROM schema_migrations WHERE version = ?')
        .get(migration.version);
      if (existing) {
        if (existing.checksum !== migration.checksum) {
          throw new Error(
            `migration ${migration.version} (${migration.name}) was already applied with a different checksum`,
          );
        }
        db.exec('COMMIT');
        continue;
      }
      db.exec(migration.sql);
      db.prepare(
        `INSERT INTO schema_migrations (version, name, checksum, applied_at)
         VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
      ).run(migration.version, migration.name, migration.checksum);
      db.exec('COMMIT');
      applied.push(migration.version);
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // A failed COMMIT may already have ended the transaction.
      }
      throw error;
    }
  }

  const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get();
  return { applied, schemaVersion: row?.version ?? 0 };
}

/**
 * Close a database handle if it is still open. Safe to call more than once.
 * @param {DatabaseSync | null | undefined} db
 */
export function closeDb(db) {
  if (db && db.isOpen) db.close();
}
