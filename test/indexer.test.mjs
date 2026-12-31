/**
 * M15-03 — Indexer tests (FTS5 rebuild, catch-up, crash/restart, fallback,
 * index_lag / index_retry). Every SQLite file is a mkdtemp database under
 * os.tmpdir() and is removed in t.after; no real fish data or profile is
 * touched. Time is always injected as a fixed literal/clock.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MEMORY_PROTOCOL_SNAPSHOT,
  MEMORY_VERSION_SNAPSHOT,
} from '../src/contract/contract-shape.mjs';
import { createIndexer, INDEX_AUDIT_ACTIONS, INDEX_META } from '../src/indexer/indexer.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { openDb } from '../src/storage/sqlite.mjs';

const T0 = '2027-02-01T00:00:00.000Z';
const T0_MS = Date.parse(T0);
const isoAt = (ms) => new Date(T0_MS + ms).toISOString();

function tempStore(t, { now = () => T0 } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'associative-memory-m15-03-'));
  const file = path.join(dir, 'memory.sqlite');
  let db = openDb(file);
  let repo = new Repository(db, { now });
  t.after(() => {
    try {
      repo.close();
    } catch {
      // already closed by a crash/reopen scenario
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    file,
    get db() {
      return db;
    },
    get repo() {
      return repo;
    },
    reopen() {
      repo.close();
      db = openDb(file);
      repo = new Repository(db, { now });
      return repo;
    },
  };
}

function makeIndexer(store, options = {}) {
  return createIndexer({ repository: store.repo, db: store.db, now: () => T0, ...options });
}

function addRecord(repo, id, overrides = {}) {
  return repo.insertRecord({
    id,
    kind: 'episodic',
    entry: 'curiosity',
    domain: 'self',
    gist: `gist ${id}`,
    herWords: `原话 ${id}`,
    confidence: 0.5,
    importance: 0.5,
    storageStrength: 0.5,
    retrievalStrength: 1.0,
    state: 'provisional',
    validFrom: T0,
    lastTouchedAt: T0,
    policyVersion: 'v1.1',
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  });
}

/** FTS rows as plain objects for deepStrictEqual. */
function ftsRows(db) {
  return db
    .prepare(
      `SELECT record_id AS recordId, gist, her_words AS herWords, grams
       FROM record_index_fts ORDER BY record_id`,
    )
    .all()
    .map((row) => ({ ...row }));
}

/** The canonical snapshot a rebuild must reproduce: live, non-tombstoned rows. */
function canonicalIndexRows(repo, db) {
  const tombstoned = new Set(
    db.prepare('SELECT record_id AS recordId FROM am_tombstone').all().map((row) => row.recordId),
  );
  return repo
    .findRecords({})
    .filter((record) => !tombstoned.has(record.id) && ['active', 'provisional'].includes(record.state))
    .map((record) => ({
      recordId: record.id,
      gist: record.gist,
      herWords: record.herWords ?? null,
    }))
    .sort((left, right) => (left.recordId < right.recordId ? -1 : left.recordId > right.recordId ? 1 : 0));
}

function ftsTextRows(db) {
  return ftsRows(db).map(({ recordId, gist, herWords }) => ({ recordId, gist, herWords }));
}

function makeIndexDescriptor() {
  const flags = { enabled: true, paused: false };
  const descriptor = {
    protocol: MEMORY_PROTOCOL_SNAPSHOT,
    versionRange: MEMORY_VERSION_SNAPSHOT,
    id: 'dsh-fish:m15-03-indexer',
    label: 'm15 indexer test descriptor',
    version: '1.0.0',
    ownerId: 'm15-indexer-owner',
    requires: [],
    isEnabled: () => flags.enabled,
    isPaused: () => flags.paused,
    setEnabled: (value) => {
      flags.enabled = value === true;
    },
    ownsSession: (sessionId) => sessionId === 'desk-1',
    sessions: () => [{ id: 'desk-1', channelId: 'owner:desk' }],
    requestConnection: () => ({ ok: true }),
    transferStatus: () => ({ state: 'idle' }),
    sessionContext: () => null,
    beforeMemoryStep: () => null,
    contextForStep: () => null,
    sanitizeMemory: (value) => value,
    acceptHuman: () => null,
  };
  return { descriptor, flags };
}

// ---------------------------------------------------------------------------
// Full rebuild from canonical
// ---------------------------------------------------------------------------

test('M15-03: rebuild from canonical is deterministic/idempotent and leaves canonical + exactly 16 am_* tables intact', (t) => {
  const store = tempStore(t);
  addRecord(store.repo, 'r1', {
    gist: '渡鸦能记住人脸',
    herWords: '渡鸦实验记录持续数年',
    state: 'active',
  });
  addRecord(store.repo, 'r2', {
    gist: '她喜欢在雨天听爵士乐',
    herWords: '雨天和爵士黑胶',
  });
  addRecord(store.repo, 'r3', {
    gist: '一条已经 forgotten 的记录',
    herWords: '不应进索引',
    state: 'forgotten',
  });
  const canonicalBefore = structuredClone(store.repo.findRecords({}));
  const indexer = makeIndexer(store);

  const before = indexer.getStatus();
  assert.equal(before.initialized, false);
  assert.equal(before.pending, 2);
  assert.equal(before.indexed, 0);
  assert.equal(before.vector.available, false);

  const first = indexer.rebuild();
  assert.equal(first.ok, true);
  assert.deepEqual(first.indexed, ['r1', 'r2']);
  assert.equal(first.indexed_count, 2);
  assert.deepEqual(ftsTextRows(store.db), canonicalIndexRows(store.repo, store.db));
  assert.equal(ftsRows(store.db).some((row) => row.recordId === 'r3'), false);

  // Idempotent: a second rebuild produces the same rows and the same rowids.
  const snapshot = ftsRows(store.db);
  const rowids = store.db
    .prepare('SELECT rowid AS rid, record_id AS recordId FROM record_index_fts ORDER BY record_id')
    .all()
    .map((row) => ({ ...row }));
  const second = indexer.rebuild();
  assert.equal(second.ok, true);
  assert.deepEqual(second.indexed, ['r1', 'r2']);
  assert.deepEqual(ftsRows(store.db), snapshot);
  assert.deepEqual(
    store.db
      .prepare('SELECT rowid AS rid, record_id AS recordId FROM record_index_fts ORDER BY record_id')
      .all()
      .map((row) => ({ ...row })),
    rowids,
  );
  assert.equal(second.rebuild_count, 2);

  // Canonical is not a target: nothing changed, including the non-indexed row.
  assert.deepEqual(store.repo.findRecords({}), canonicalBefore);
  assert.equal(store.repo.getRecord('r3').state, 'forgotten');

  // The derived table must not change the canonical table count/migration.
  const fmTables = store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'am_%' ORDER BY name")
    .all()
    .map((row) => row.name);
  assert.equal(fmTables.length, 16);
  assert.equal(fmTables.includes('record_index_fts'), false);
  assert.equal(store.repo.getMeta('schema_version'), '1');
  assert.equal(
    store.db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n,
    3,
  );

  // search uses the rebuilt FTS5 index and finds both languages/token paths.
  const raven = indexer.search('渡鸦');
  assert.equal(raven.ok, true);
  assert.equal(raven.backend, 'fts5');
  assert.equal(raven.hits[0].recordId, 'r1');
  const jazz = indexer.search('爵士');
  assert.equal(jazz.hits[0].recordId, 'r2');
  assert.equal(indexer.search('根本找不到的词').hits.length, 0);
});

// ---------------------------------------------------------------------------
// Incremental catch-up
// ---------------------------------------------------------------------------

test('M15-03: catchUp incrementally indexes insert/update/state changes and only rewrites changed FTS rows', (t) => {
  const store = tempStore(t);
  let clock = T0_MS;
  const indexer = createIndexer({
    repository: store.repo,
    db: store.db,
    now: () => isoAt(clock),
  });
  addRecord(store.repo, 'r1', { gist: '旧词 渡鸦能记住人脸', herWords: '旧词 原话' });

  clock = 1000;
  let caught = indexer.catchUp();
  assert.equal(caught.ok, true);
  assert.deepEqual(caught.indexed, ['r1']);
  assert.equal(caught.index_lag, 1000);
  assert.equal(indexer.search('旧词').hits[0].recordId, 'r1');

  // Canonical gist/her_words update -> same id must be replaced, not duplicated.
  store.repo.updateRecord('r1', {
    gist: '新词 渡鸦能记住人脸',
    herWords: '新词 原话',
    updatedAt: isoAt(1500),
  });
  assert.equal(indexer.getStatus().pending, 1);
  clock = 2000;
  caught = indexer.catchUp();
  assert.deepEqual(caught.indexed, ['r1']);
  assert.equal(caught.unchanged, 0);
  assert.equal(
    store.db.prepare("SELECT COUNT(*) AS n FROM record_index_fts WHERE record_id = 'r1'").get().n,
    1,
  );
  assert.equal(indexer.search('旧词').hits.length, 0);
  assert.equal(indexer.search('新词').hits[0].recordId, 'r1');
  const updatedRow = ftsRows(store.db).find((row) => row.recordId === 'r1');
  assert.equal(updatedRow.gist, '新词 渡鸦能记住人脸');
  assert.equal(updatedRow.herWords, '新词 原话');

  // Insert only the new row in the next pass; the unchanged row is skipped.
  addRecord(store.repo, 'r2', {
    gist: '雨天爵士乐',
    herWords: '爵士黑胶',
    createdAt: isoAt(2000),
    updatedAt: isoAt(2000),
  });
  clock = 2500;
  caught = indexer.catchUp();
  assert.deepEqual(caught.indexed, ['r2']);
  assert.equal(caught.unchanged, 1);
  assert.equal(caught.index_lag, 500);
  assert.equal(indexer.getStatus().pending, 0);

  // A second pass is a no-op and keeps the last observed lag.
  caught = indexer.catchUp();
  assert.deepEqual(caught.indexed, []);
  assert.deepEqual(caught.removed, []);
  assert.equal(caught.unchanged, 2);
  assert.equal(caught.index_lag, 500);

  // An importance-only update changes nothing in the text index.
  store.repo.updateRecord('r2', { importance: 0.9, updatedAt: isoAt(2600) });
  clock = 3000;
  caught = indexer.catchUp();
  assert.deepEqual(caught.indexed, []);
  assert.equal(caught.unchanged, 2);

  // State leaving active/provisional removes the row.
  store.repo.updateRecord('r1', { state: 'expired', updatedAt: isoAt(3000) });
  clock = 3500;
  caught = indexer.catchUp();
  assert.deepEqual(caught.indexed, []);
  assert.deepEqual(caught.removed, ['r1']);
  assert.equal(indexer.search('新词').hits.length, 0);
  assert.equal(
    store.db.prepare("SELECT COUNT(*) AS n FROM record_index_fts WHERE record_id = 'r1'").get().n,
    0,
  );

  // Bringing it back to a live state re-indexes it.
  store.repo.updateRecord('r1', { state: 'provisional', updatedAt: isoAt(3600) });
  clock = 4000;
  caught = indexer.catchUp();
  assert.deepEqual(caught.indexed, ['r1']);
  assert.equal(indexer.search('新词').hits[0].recordId, 'r1');
});

// ---------------------------------------------------------------------------
// Tombstone / deletion
// ---------------------------------------------------------------------------

test('M15-03: am_tombstone, forgotten state and raw deletion remove index hits; tombstoned rows never leak while stale', (t) => {
  const store = tempStore(t);
  const indexer = makeIndexer(store);
  addRecord(store.repo, 'r1', { gist: '墓碑 渡鸦能记住人脸', herWords: '墓碑 原话', state: 'active' });
  addRecord(store.repo, 'r2', { gist: '遗忘 雨天爵士乐', herWords: '遗忘 原话' });
  addRecord(store.repo, 'r3', { gist: '删除 铜绿锈迹', herWords: '删除 原话' });
  assert.equal(indexer.catchUp().indexed.length, 3);
  assert.equal(indexer.search('渡鸦').hits[0].recordId, 'r1');

  // Insert the tombstone directly (the M1-06 delete path also sets state);
  // search must hide it immediately, before catch-up catches up.
  store.repo.insertTombstone({
    recordId: 'r1',
    action: 'forget',
    at: isoAt(1000),
    reasonHash: null,
  });
  assert.equal(indexer.search('渡鸦').hits.length, 0);
  assert.equal(indexer.getStatus().pending, 1);

  let caught = indexer.catchUp();
  assert.deepEqual(caught.removed, ['r1']);
  assert.equal(indexer.search('渡鸦').hits.length, 0);
  assert.equal(
    store.db.prepare("SELECT COUNT(*) AS n FROM record_index_fts WHERE record_id = 'r1'").get().n,
    0,
  );

  // A canonical state change to forgotten also removes the row.
  store.repo.updateRecord('r2', { state: 'forgotten', updatedAt: isoAt(1100) });
  caught = indexer.catchUp();
  assert.deepEqual(caught.removed, ['r2']);
  assert.equal(indexer.search('爵士').hits.length, 0);

  // Deleting the canonical row entirely leaves an orphan FTS row that the
  // next reconciliation removes.
  store.db.exec("DELETE FROM am_record WHERE id = 'r3'");
  assert.equal(indexer.getStatus().pending, 1);
  caught = indexer.catchUp();
  assert.deepEqual(caught.removed, ['r3']);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM record_index_fts').get().n, 0);
  assert.equal(indexer.search('铜绿').hits.length, 0);
  assert.equal(indexer.getStatus().pending, 0);
});

// ---------------------------------------------------------------------------
// Crash / restart and a dropped FTS table
// ---------------------------------------------------------------------------

test('M15-03: a commit that never reached the index survives close/reopen and catchUp catches it up; a dropped FTS table is rebuildable', (t) => {
  const store = tempStore(t);
  addRecord(store.repo, 'r1', { gist: '渡鸦能记住人脸', herWords: '渡鸦实验记录' });
  addRecord(store.repo, 'r2', { gist: '雨天听爵士', herWords: '爵士黑胶' });
  let indexer = makeIndexer(store);
  assert.deepEqual(indexer.catchUp().indexed, ['r1', 'r2']);

  // Canonical commit happens, then the process "crashes" before catchUp.
  addRecord(store.repo, 'r3', { gist: '崩溃之后的 补建记录', herWords: '补建 原话' });
  store.repo.close();
  store.reopen();
  indexer = makeIndexer(store);
  const afterRestart = indexer.getStatus();
  assert.equal(afterRestart.pending, 1);
  assert.equal(afterRestart.indexed, 2);
  let caught = indexer.catchUp();
  assert.equal(caught.ok, true);
  assert.deepEqual(caught.indexed, ['r3']);
  assert.equal(indexer.getStatus().pending, 0);
  assert.deepEqual(ftsTextRows(store.db), canonicalIndexRows(store.repo, store.db));
  assert.equal(indexer.search('补建').hits[0].recordId, 'r3');

  // Drop the whole derived table: search degrades to keyword, rebuild recreates.
  store.db.exec('DROP TABLE record_index_fts');
  const dropped = indexer.getStatus();
  assert.equal(dropped.initialized, false);
  assert.equal(dropped.pending, 3);
  const keyword = indexer.search('渡鸦');
  assert.equal(keyword.ok, true);
  assert.equal(keyword.backend, 'keyword');
  assert.equal(keyword.hits.some((hit) => hit.recordId === 'r1'), true);

  const rebuilt = indexer.rebuild();
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.indexed.length, 3);
  assert.deepEqual(ftsTextRows(store.db), canonicalIndexRows(store.repo, store.db));
  assert.equal(indexer.search('渡鸦').backend, 'fts5');

  // Dropping again is also recovered by plain catchUp (ensure + full diff).
  store.db.exec('DROP TABLE record_index_fts');
  caught = indexer.catchUp();
  assert.equal(caught.ok, true);
  assert.equal(caught.indexed.length, 3);
  assert.deepEqual(ftsTextRows(store.db), canonicalIndexRows(store.repo, store.db));
});

// ---------------------------------------------------------------------------
// No sqlite-vec: FTS5 + keyword fallback, read-only search
// ---------------------------------------------------------------------------

test('M15-03: no sqlite-vec -> no load, clear fallback report, FTS5 + keyword search stays read-only', (t) => {
  const store = tempStore(t);
  addRecord(store.repo, 'r1', { gist: '无向量也能关键词命中', herWords: '回退 关键词 路径' });
  const indexer = makeIndexer(store);

  const status = indexer.getStatus();
  assert.equal(status.vector.available, false);
  assert.equal(status.vector.loaded, false);
  assert.equal(status.vector.used, false);
  assert.equal(status.vector.fallback, 'fts5+keyword');
  assert.match(status.vector.reason, /sqlite-vec/);
  assert.throws(() => store.db.prepare('SELECT vec_version() AS version').get());

  assert.equal(indexer.catchUp().ok, true);
  const viaFts = indexer.search('关键词');
  assert.equal(viaFts.ok, true);
  assert.equal(viaFts.backend, 'fts5');
  assert.equal(viaFts.vector.used, false);
  assert.equal(viaFts.hits[0].recordId, 'r1');

  // Without the FTS table search falls back to canonical keyword and writes
  // nothing, even across 50 calls.
  store.db.exec('DROP TABLE record_index_fts');
  const metaBefore = store.repo.listMeta();
  const recordsBefore = structuredClone(store.repo.findRecords({}));
  for (let index = 0; index < 50; index += 1) {
    const viaKeyword = indexer.search(index % 2 === 0 ? '关键词' : ['无向量', '回退']);
    assert.equal(viaKeyword.ok, true);
    assert.equal(viaKeyword.backend, 'keyword');
    assert.equal(viaKeyword.hits[0].recordId, 'r1');
    assert.equal(viaKeyword.vector.used, false);
  }
  assert.deepEqual(store.repo.listMeta(), metaBefore);
  assert.deepEqual(store.repo.findRecords({}), recordsBefore);
  assert.equal(indexer.getStatus().initialized, false);

  // Degenerate cues return an empty successful result rather than throwing.
  assert.deepEqual(indexer.search(null).hits, []);
  assert.equal(indexer.search('').ok, true);
  assert.equal(indexer.search('', { limit: 0 }).hits.length, 0);
});

// ---------------------------------------------------------------------------
// index_lag / index_retry and retry after a failed index transaction
// ---------------------------------------------------------------------------

test('M15-03: index_lag / index_retry live in am_meta, failed indexing leaves canonical committed, the next catchUp retries', (t) => {
  const store = tempStore(t);
  let clock = T0_MS;
  const indexer = createIndexer({
    repository: store.repo,
    db: store.db,
    now: () => isoAt(clock),
  });
  addRecord(store.repo, 'r1', { gist: '渡鸦能记住人脸', herWords: '渡鸦原话' });

  clock = 2500;
  const first = indexer.catchUp();
  assert.equal(first.ok, true);
  assert.equal(first.index_lag, 2500);
  assert.equal(store.repo.getMeta(INDEX_META.lag), '2500');
  assert.equal(store.repo.getMeta(INDEX_META.retry), '0');
  assert.equal(store.repo.getMeta(INDEX_META.watermark), isoAt(2500));
  assert.equal(indexer.metrics().index_lag, 2500);
  assert.equal(indexer.metrics().index_retry, 0);
  assert.equal(indexer.getStatus().watermark.at, isoAt(2500));
  assert.equal(indexer.getStatus().watermark.revision, 1);
  assert.equal(indexer.getStatus().watermark.records, 1);

  // A second canonical commit that is visible but not yet indexed.
  const committedAt = isoAt(2500);
  addRecord(store.repo, 'r2', {
    gist: '爵士乐与雨天',
    herWords: '爵士黑胶',
    createdAt: committedAt,
    updatedAt: committedAt,
  });
  clock = 3500;
  const canonicalR2 = structuredClone(store.repo.getRecord('r2'));
  const watermarkBefore = store.repo.getMeta(INDEX_META.watermark);

  // Simulate an index-side failure (not a canonical failure): a trigger on
  // am_meta aborts the success-meta write at the end of the index transaction,
  // so the FTS insert and the watermark write roll back together.
  store.db.exec(`
    CREATE TRIGGER am_test_fail_index_watermark
    BEFORE UPDATE ON am_meta
    WHEN NEW.key = 'index_watermark'
    BEGIN
      SELECT RAISE(ABORT, 'injected index failure');
    END
  `);
  const failed = indexer.catchUp();
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'INDEX_FAILED');
  assert.equal(failed.retryable, true);
  assert.match(failed.detail, /injected index failure/);

  // Canonical survived; the index transaction rolled back; retry is recorded.
  assert.deepEqual(store.repo.getRecord('r2'), canonicalR2);
  assert.equal(store.repo.getRecord('r1').gist, '渡鸦能记住人脸');
  assert.equal(
    store.db.prepare("SELECT COUNT(*) AS n FROM record_index_fts WHERE record_id = 'r2'").get().n,
    0,
  );
  assert.equal(store.repo.getMeta(INDEX_META.watermark), watermarkBefore);
  assert.equal(store.repo.getMeta(INDEX_META.retry), '1');
  assert.match(store.repo.getMeta(INDEX_META.lastError), /injected index failure/);
  assert.equal(indexer.getStatus().index_retry, 1);
  assert.equal(indexer.metrics().index_retry, 1);
  assert.equal(indexer.getStatus().pending, 1);
  assert.equal(indexer.getStatus().last_error.includes('injected index failure'), true);
  const failureAudits = store.repo.findAudits({ action: INDEX_AUDIT_ACTIONS.FAILED });
  assert.equal(failureAudits.length, 1);
  assert.equal(failureAudits[0].objectType, 'index');
  assert.match(failureAudits[0].note, /kind=catchUp;retry=1/);
  assert.match(failureAudits[0].afterHash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(failureAudits).includes('渡鸦'), false, 'audit must not carry record text');
  // The old index row is still there; only the new row is pending.
  assert.equal(indexer.search('渡鸦').hits[0].recordId, 'r1');

  // Remove the injected failure: the next catchUp is the retry and succeeds.
  store.db.exec('DROP TRIGGER am_test_fail_index_watermark');
  clock = 4000;
  const retried = indexer.catchUp();
  assert.equal(retried.ok, true);
  assert.deepEqual(retried.indexed, ['r2']);
  assert.equal(retried.index_lag, 1500);
  assert.equal(retried.index_lag_max, 2500);
  assert.equal(retried.index_retry, 1);
  assert.equal(indexer.getStatus().pending, 0);
  assert.equal(indexer.getStatus().last_error, null);
  assert.equal(store.repo.findAudits({ action: INDEX_AUDIT_ACTIONS.FAILED }).length, 1);
  assert.equal(store.repo.getMeta(INDEX_META.lastError), '');
  assert.equal(store.repo.getMeta(INDEX_META.retry), '1');
  assert.equal(store.repo.getMeta(INDEX_META.watermark), isoAt(4000));
  assert.equal(indexer.search('爵士').hits[0].recordId, 'r2');
  assert.deepEqual(store.repo.getRecord('r2'), canonicalR2);
});

// ---------------------------------------------------------------------------
// Provider wiring: post-commit catch-up, gated maintenance/search, 50 recalls
// ---------------------------------------------------------------------------

test('M15-03 provider wiring: committed writes auto-index, maintenance/search are gated, 50 recalls stay read-only', async (t) => {
  const store = tempStore(t, { now: () => T0 });
  let seq = 0;
  const provider = createAssociativeMemoryProvider({
    repository: store.repo,
    now: () => T0,
    newId: (prefix) => `${prefix}_idx_${++seq}`,
  });
  t.after(() => {
    try {
      provider.close();
    } catch {
      // already closed
    }
  });
  assert.equal(provider.__debug().indexerConfigured, true);

  const { descriptor, flags } = makeIndexDescriptor();
  const handle = provider.registerConsumer(descriptor);
  const scope = { sessionId: 'desk-1', context: { channelId: 'owner:desk' } };

  // No bound Session yet: index maintenance is refused and writes nothing
  // (the lazy FTS schema has not even been created).
  const deniedUnbound = handle.internal.maintenance.runIndex(scope);
  assert.equal(deniedUnbound.ok, false);
  assert.equal(deniedUnbound.code, 'NOT_OWNER');
  assert.equal(
    store.db
      .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'record_index_fts'")
      .get().n,
    0,
  );

  assert.equal(handle.bindSession('desk-1', { channelId: 'owner:desk' }).ok, true);

  const opened = handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: 'idx-open-1',
      herWords: '渡鸦真的记得住人脸吗？',
      whyInteresting: '我想知道渡鸦能记多久',
      gap: { known: ['渡鸦会认人'], missing: '能记多久' },
      whyNow: '这一轮她自己问起',
    },
  });
  assert.equal(opened.ok, true);
  // The auto catch-up is deferred (setImmediate) and single-flight; awaiting
  // whenIdle() is the deterministic way to wait for the post-commit drain.
  await handle.internal.index.whenIdle();
  // open_question writes no MemoryRecord, so the post-commit catchUp has
  // nothing to index (it does record its watermark observability keys).
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM record_index_fts').get().n, 0);

  const appraiseRequest = {
    opKey: 'idx-app-1',
    questionId: opened.questionId,
    herWords: '原来能记好几年，不过实验只有 12 只鸟',
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: '渡鸦能记住人脸，实验记录持续数年' },
  };
  const appraised = handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: appraiseRequest,
  });
  assert.equal(appraised.ok, true);
  assert.equal(typeof appraised.recordId, 'string');
  await handle.internal.index.whenIdle();

  // The committed handle.write was followed by the in-process catchUp.
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM record_index_fts').get().n, 1);
  assert.equal(store.repo.getMeta(INDEX_META.watermark), T0);
  const status = handle.internal.maintenance.indexStatus(scope);
  assert.equal(status.ok, true);
  assert.equal(status.initialized, true);
  assert.equal(status.indexed, 1);
  assert.equal(status.pending, 0);
  assert.equal(status.index_retry, 0);
  assert.equal(status.vector.available, false);
  assert.equal(status.watermark.at, T0);

  // Replaying the same opKey is not a new write, so no new index pass/meta
  // write is triggered.
  const metaAfterWrite = store.repo.listMeta();
  const replay = handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: appraiseRequest,
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.deepEqual(store.repo.listMeta(), metaAfterWrite);

  // Gated read-only candidate search (FTS5 path).
  const found = handle.internal.index.search({ ...scope, query: '渡鸦 人脸', limit: 5 });
  assert.equal(found.ok, true);
  assert.equal(found.backend, 'fts5');
  assert.ok(found.hits.some((hit) => hit.recordId === appraised.recordId));
  const wrongChannel = handle.internal.index.search({
    sessionId: 'desk-1',
    context: { channelId: 'group:g1' },
    query: '渡鸦',
  });
  assert.equal(wrongChannel.ok, false);
  assert.equal(wrongChannel.code, 'NOT_OWNER');
  assert.deepEqual(wrongChannel.hits, []);

  // A direct canonical insert (not through handle.write) becomes pending; the
  // gated maintenance catch-up picks it up.
  addRecord(store.repo, 'manual-1', { gist: '手工补建 渡鸦', herWords: '手工补建 原话' });
  assert.equal(handle.internal.maintenance.indexStatus(scope).pending, 1);
  const caught = handle.internal.maintenance.runIndex({ ...scope, now: T0 });
  assert.equal(caught.ok, true);
  assert.ok(caught.indexed.includes('manual-1'));
  assert.equal(handle.internal.maintenance.indexStatus(scope).pending, 0);
  const metrics = handle.internal.maintenance.indexMetrics(scope);
  assert.equal(metrics.ok, true);
  assert.equal(typeof metrics.index_lag, 'number');
  assert.equal(metrics.index_retry, 0);

  // Provider-level convenience uses the same gated handle entry.
  const viaProvider = provider.runIndexMaintenance({ ...scope, now: T0 });
  assert.equal(viaProvider.ok, true);

  // rebuildIndex is gated too and reproduces canonical exactly.
  const rebuilt = handle.internal.maintenance.rebuildIndex(scope);
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.rebuilt, true);
  assert.deepEqual(ftsTextRows(store.db), canonicalIndexRows(store.repo, store.db));

  // Flag checks mirror runDecay's maintenance authorization.
  flags.enabled = false;
  const disabled = handle.internal.maintenance.runIndex(scope);
  assert.equal(disabled.ok, false);
  assert.equal(disabled.code, 'NOT_OWNER');
  flags.enabled = true;
  flags.paused = true;
  const paused = handle.internal.maintenance.runIndex(scope);
  assert.equal(paused.ok, false);
  assert.equal(paused.code, 'NOT_OWNER');
  flags.paused = false;
  store.repo.setMeta('control.global_paused', '1');
  const globalPaused = handle.internal.maintenance.runIndex(scope);
  assert.equal(globalPaused.ok, false);
  assert.equal(globalPaused.code, 'NOT_OWNER');
  store.repo.setMeta('control.global_paused', '0');

  // 50 real handle.recall calls (lazy-loaded M1-05 recall-service): the new
  // index wiring must not add a write/touch to the read path.
  const recordsBefore = structuredClone(store.repo.findRecords({}));
  const metaBefore = store.repo.listMeta();
  const touchesBefore = store.repo.findTouches({}).length;
  const auditsBefore = store.repo.findAudits({}).length;
  let sawHit = false;
  for (let index = 0; index < 50; index += 1) {
    const result = await handle.recall({
      ...scope,
      query: '渡鸦 人脸',
      mode: ['companion', 'task', 'mixed'][index % 3],
      topK: 5,
    });
    assert.equal(result.ok, true);
    if (result.hits.some((hit) => hit.record.id === appraised.recordId)) sawHit = true;
  }
  assert.equal(sawHit, true);
  assert.deepEqual(store.repo.findRecords({}), recordsBefore);
  assert.deepEqual(store.repo.listMeta(), metaBefore);
  assert.equal(store.repo.findTouches({}).length, touchesBefore);
  assert.equal(store.repo.findAudits({}).length, auditsBefore);
});

// ---------------------------------------------------------------------------
// Round-5 fixes: search hard filters (DoNotMention / validity / paused /
// tombstone), candidate-only hits, limit-after-filter, deferred single-flight
// ---------------------------------------------------------------------------

test('M15-03 search hard filters: DoNotMention, validTo/expiresAt/validFrom, paused/retracted/tombstone are excluded; hits are candidate ids only', (t) => {
  const store = tempStore(t);
  let clock = 5000;
  const indexer = createIndexer({
    repository: store.repo,
    db: store.db,
    now: () => isoAt(clock),
  });
  const add = (id, overrides = {}) => addRecord(store.repo, id, {
    gist: `渡鸦 ${id}`,
    herWords: `原话 ${id}`,
    ...overrides,
  });
  add('live', { gist: '渡鸦 可见记录', herWords: '可见原话', state: 'active' });
  add('to', { gist: '渡鸦 有效期已过', validTo: isoAt(4000) });
  add('ex', { gist: '渡鸦 复核期已过', expiresAt: isoAt(3000) });
  add('ret', { gist: '渡鸦 已撤回', state: 'retracted' });
  add('paused', { gist: '渡鸦 暂停记录', paused: true });
  add('future', { gist: '渡鸦 未来才生效', validFrom: isoAt(9000) });
  add('tomb', { gist: '渡鸦 墓碑记录' });
  add('dm-record', { gist: '渡鸦 禁提记录', herWords: '普通原话' });
  add('dm-term', { gist: '渡鸦 禁词记录', herWords: '这里包含私密暗号' });
  assert.equal(indexer.catchUp().ok, true);

  store.repo.insertTombstone({
    recordId: 'tomb',
    action: 'forget',
    at: isoAt(5000),
    reasonHash: null,
  });
  const recordDnm = store.repo.insertDoNotMention({
    id: 'dnm-1',
    scope: 'owner:desk',
    target: { kind: 'record', ref: 'dm-record' },
    source: 'owner',
    createdAt: T0,
    updatedAt: T0,
  });
  store.repo.insertDoNotMention({
    id: 'dnm-2',
    scope: 'owner:desk',
    target: { kind: 'term', ref: '私密暗号' },
    source: 'owner',
    createdAt: T0,
    updatedAt: T0,
  });

  const result = indexer.search('渡鸦', {
    limit: 20,
    sessionId: 'desk-1',
    channelId: 'owner:desk',
  });
  assert.equal(result.ok, true);
  assert.equal(result.backend, 'fts5');
  assert.equal(result.total, 1);
  assert.deepEqual(result.hits.map((hit) => hit.recordId), ['live']);
  for (const hidden of ['to', 'ex', 'ret', 'paused', 'future', 'tomb', 'dm-record', 'dm-term']) {
    assert.equal(result.hits.some((hit) => hit.recordId === hidden), false, hidden);
  }
  for (const hit of result.hits) {
    assert.deepEqual(Object.keys(hit).sort(), [
      'dormant', 'matchedTerms', 'recordId', 'relevance', 'score', 'via',
    ]);
    assert.equal(Object.hasOwn(hit, 'record'), false);
  }
  assert.equal(JSON.stringify(result).includes('可见原话'), false, 'hits must not carry record text');
  assert.equal(JSON.stringify(result).includes('可见记录'), false);

  // Revoking the record-target entry restores that record; the term entry
  // still blocks dm-term. A DoNotMention scoped to another channel must not
  // block an owner:desk search.
  store.repo.updateDoNotMention(recordDnm.id, {
    state: 'revoked',
    revokedAt: isoAt(5000),
    updatedAt: isoAt(5000),
  });
  store.repo.insertDoNotMention({
    id: 'dnm-3',
    scope: 'group:g1',
    target: { kind: 'record', ref: 'live' },
    source: 'owner',
    createdAt: T0,
    updatedAt: T0,
  });
  const afterRevoke = indexer.search('渡鸦', {
    limit: 20,
    sessionId: 'desk-1',
    channelId: 'owner:desk',
  });
  assert.deepEqual(
    afterRevoke.hits.map((hit) => hit.recordId).sort(),
    ['dm-record', 'live'],
  );
  assert.equal(afterRevoke.hits.some((hit) => hit.recordId === 'dm-term'), false);
});

test('M15-03 limit-after-filter (R5-F3): tombstone ghosts and paused rows cannot crowd visible matches out of a small limit', (t) => {
  const store = tempStore(t);
  const indexer = makeIndexer(store);
  const addDup = (id, overrides = {}) => addRecord(store.repo, id, {
    gist: '渡鸦重复',
    herWords: '重复 原话',
    ...overrides,
  });
  for (let index = 0; index < 49; index += 1) {
    addDup(`g${String(index).padStart(2, '0')}`);
  }
  addDup('v1');
  addDup('v2');
  assert.equal(indexer.catchUp().indexed.length, 51);
  assert.equal(indexer.search('渡鸦', { limit: 5 }).total, 51);

  // 49 tombstoned-but-not-caught-up FTS ghosts sit in front of the live rows.
  for (let index = 0; index < 49; index += 1) {
    store.repo.insertTombstone({
      recordId: `g${String(index).padStart(2, '0')}`,
      action: 'forget',
      at: T0,
      reasonHash: null,
    });
  }
  assert.equal(indexer.getStatus().pending, 49);
  const limited = indexer.search('渡鸦', { limit: 1 });
  assert.equal(limited.backend, 'fts5');
  assert.equal(limited.total, 2);
  assert.equal(limited.hits.length, 1);
  assert.equal(['v1', 'v2'].includes(limited.hits[0].recordId), true);
  const both = indexer.search('渡鸦', { limit: 5 });
  assert.deepEqual(both.hits.map((hit) => hit.recordId).sort(), ['v1', 'v2']);
  indexer.catchUp();
  assert.deepEqual(
    indexer.search('渡鸦', { limit: 5 }).hits.map((hit) => hit.recordId).sort(),
    ['v1', 'v2'],
  );

  // 49 paused (permanently indexed but invisible) rows + 2 live rows.
  const pausedStore = tempStore(t);
  const pausedIndexer = makeIndexer(pausedStore);
  for (let index = 0; index < 49; index += 1) {
    addRecord(pausedStore.repo, `pg${String(index).padStart(2, '0')}`, {
      gist: '渡鸦重复',
      herWords: '重复 原话',
      paused: true,
    });
  }
  addRecord(pausedStore.repo, 'pv1', { gist: '渡鸦重复', herWords: '重复 原话' });
  addRecord(pausedStore.repo, 'pv2', { gist: '渡鸦重复', herWords: '重复 原话' });
  assert.equal(pausedIndexer.catchUp().indexed.length, 51);
  const paused = pausedIndexer.search('渡鸦', { limit: 1 });
  assert.equal(paused.backend, 'fts5');
  assert.equal(paused.total, 2);
  assert.equal(paused.hits.length, 1);
  assert.deepEqual(
    pausedIndexer.search('渡鸦', { limit: 5 }).hits.map((hit) => hit.recordId).sort(),
    ['pv1', 'pv2'],
  );
});

test('M15-03 post-write catch-up is deferred and single-flight; an async overlap coalesces and a failed pass is audited/queryable', async (t) => {
  const store = tempStore(t, { now: () => T0 });
  const realIndexer = createIndexer({ repository: store.repo, db: store.db, now: () => T0 });
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  let blockNext = false;
  let releaseFirst = null;
  const indexPort = {
    catchUp() {
      calls += 1;
      active += 1;
      if (active > maxActive) maxActive = active;
      const finish = () => {
        try {
          return realIndexer.catchUp();
        } finally {
          active -= 1;
        }
      };
      if (blockNext) {
        blockNext = false;
        return new Promise((resolve) => {
          releaseFirst = () => resolve(finish());
        });
      }
      return finish();
    },
    search: (cue, opts) => realIndexer.search(cue, opts),
    getStatus: () => realIndexer.getStatus(),
    metrics: () => realIndexer.metrics(),
  };
  let seq = 0;
  const provider = createAssociativeMemoryProvider({
    repository: store.repo,
    now: () => T0,
    newId: (prefix) => `${prefix}_sched_${++seq}`,
    indexer: indexPort,
  });
  t.after(() => {
    try {
      provider.close();
    } catch {
      // already closed
    }
  });
  const { descriptor } = makeIndexDescriptor();
  const handle = provider.registerConsumer(descriptor);
  assert.equal(handle.bindSession('desk-1', { channelId: 'owner:desk' }).ok, true);
  const scope = { sessionId: 'desk-1', context: { channelId: 'owner:desk' } };

  const opened = handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: 'sched-open-1',
      herWords: '调度测试的问题是什么？',
      whyInteresting: '想看写后索引是否异步',
      gap: { known: [], missing: '调度行为' },
      whyNow: '此刻',
    },
  });
  assert.equal(opened.ok, true);
  assert.equal(calls, 0, 'handle.write returned before the scheduled catchUp ran');
  await handle.internal.index.whenIdle();
  assert.equal(calls, 1);

  // Reset the wrapper counters: now the first catchUp is made to block on a
  // promise so a second successful write arrives while it is in flight.
  calls = 0;
  maxActive = 0;
  blockNext = true;
  const appraised = handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: {
      opKey: 'sched-app-1',
      questionId: opened.questionId,
      herWords: '调度测试的回答原话',
      curious: true,
      decision: 'commit',
      candidate: { kind: 'semantic', gist: '调度测试的 渡鸦 记录' },
    },
  });
  assert.equal(appraised.ok, true);
  assert.equal(calls, 0, 'the write return is not blocked by the full catchUp diff');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(active, 1);
  assert.equal(typeof releaseFirst, 'function');

  const anchor = handle.write({
    ...scope,
    action: 'record_anchor',
    request: {
      opKey: 'sched-anchor-1',
      gist: '调度测试锚点 渡鸦',
      herWords: '锚点原话',
      kind: 'semantic',
      domain: 'self',
      anchorKind: 'preference',
      anchorSourceRef: 'sched-owner-source-1',
      ownerConfirmed: true,
      reviewAt: '2027-03-01T04:00:00.000Z',
    },
  });
  assert.equal(anchor.ok, true);
  assert.equal(calls, 1, 'a scheduled rerun waits for the in-flight catchUp');
  assert.equal(active, 1);
  assert.equal(maxActive, 1, 'no overlapping catchUp calls');

  releaseFirst();
  await handle.internal.index.whenIdle();
  assert.equal(calls, 2, 'one follow-up pass for the write that arrived in flight');
  assert.equal(maxActive, 1);
  assert.equal(active, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM record_index_fts').get().n, 2);
  assert.equal(realIndexer.getStatus().pending, 0);

  // Failure on the deferred path: audit + last_error + handle.lastError stay
  // queryable, canonical is committed, and the write result is still ok.
  store.db.exec(`
    CREATE TRIGGER am_test_fail_auto_index_watermark
    BEFORE UPDATE ON am_meta
    WHEN NEW.key = 'index_watermark'
    BEGIN
      SELECT RAISE(ABORT, 'injected auto index failure');
    END
  `);
  const failedAnchor = handle.write({
    ...scope,
    action: 'record_anchor',
    request: {
      opKey: 'sched-anchor-2',
      gist: '调度失败锚点 渡鸦',
      herWords: '失败锚点原话',
      kind: 'semantic',
      domain: 'self',
      anchorKind: 'preference',
      anchorSourceRef: 'sched-owner-source-2',
      ownerConfirmed: true,
      reviewAt: '2027-03-01T04:00:00.000Z',
    },
  });
  assert.equal(failedAnchor.ok, true);
  assert.equal(store.repo.getRecord(failedAnchor.recordId).gist, '调度失败锚点 渡鸦');
  await handle.internal.index.whenIdle();
  const failedStatus = handle.internal.maintenance.indexStatus(scope);
  assert.match(failedStatus.last_error, /injected auto index failure/);
  assert.equal(failedStatus.index_retry, 1);
  assert.equal(failedStatus.pending >= 1, true);
  assert.equal(handle.status().lastError.includes('injected auto index failure'), true);
  assert.equal(
    handle.internal.index.schedulerStats(scope).lastError.includes('injected auto index failure'),
    true,
  );
  const failureAudits = store.repo.findAudits({ action: INDEX_AUDIT_ACTIONS.FAILED });
  assert.equal(failureAudits.length, 1);
  assert.match(failureAudits[0].note, /kind=catchUp;retry=1/);
  assert.equal(
    store.db.prepare('SELECT COUNT(*) AS n FROM record_index_fts').get().n,
    2,
    'the failed pass rolled back its FTS writes',
  );

  // Remove the trigger and use the gated maintenance retry: it succeeds and
  // the pending anchor becomes visible. index_retry stays cumulative.
  store.db.exec('DROP TRIGGER am_test_fail_auto_index_watermark');
  const retried = handle.internal.maintenance.runIndex(scope);
  assert.equal(retried.ok, true);
  assert.equal(handle.internal.maintenance.indexStatus(scope).pending, 0);
  assert.equal(handle.internal.maintenance.indexStatus(scope).last_error, null);
  assert.equal(handle.internal.maintenance.indexStatus(scope).index_retry, 1);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM record_index_fts').get().n, 3);
});
