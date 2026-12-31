/**
 * FM-01 / FM-02 regression tests — migration failure receipts and the
 * non-empty target overwrite path.
 *
 * FM-01: the default packaged plugin entry must provide a working transfer
 * backup directory, and a failed backup / removeSource / activate step must
 * make the REAL fish 1.3.5 transfer coordinator throw (no commit, no
 * `complete`) while leaving the transaction retryable.
 *
 * FM-02: a non-empty target is refused by default. With explicit
 * `confirmOverwrite: true` the target's ORIGINAL snapshot is persisted
 * separately (no external backup directory needed) and survives activation;
 * after a restart the provider rollback restores the original target instead
 * of reporting UNAVAILABLE or re-applying the incoming snapshot.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { newCuriosityRecord } from '../src/core/lifecycle.mjs';
import { createAssociativeMemoryProvider, PROVIDER_ID } from '../src/provider/associative-memory-provider.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { findAssociativeMemoryContractPath } from '../src/contract/fish-contract-loader.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const T0 = '2027-06-01T12:00:00.000Z';
const OWNER = 'fm12-owner';
const SESSION = 'fm12-desk';
const OWNER_DESK = 'owner:desk';
const SCOPE = { sessionId: SESSION, context: { channelId: OWNER_DESK } };
const RECORD_ID = 'rec_fm12_incoming';
const GIST = '渡鸦 记住 人脸 fm12 一号记录';
const ORIGINAL_ID = 'rec_fm12_original';
const ORIGINAL_GIST = '目标原有记忆 fm12';

// ---------------------------------------------------------------------------
// real fish 1.3.5 coordinator + native endpoint (installed package, read-only)
// ---------------------------------------------------------------------------
const fishContractPath = findAssociativeMemoryContractPath();
const fishLibDir = fishContractPath ? path.dirname(fishContractPath) : null;
let transferMemory = null;
let memoryTransferStatus = null;
let nativeMemoryTransfer = null;
if (fishLibDir) {
  ({ transferMemory, memoryTransferStatus } = await import(
    pathToFileURL(path.join(fishLibDir, 'memory-transaction.js')).href
  ));
  ({ nativeMemoryTransfer } = await import(
    pathToFileURL(path.join(fishLibDir, 'memory-portable.js')).href
  ));
}
const fishTest = (name, fn) => {
  if (fishLibDir) return test(name, fn);
  return test(name, () => assert.fail(
    'FM-01/02 regression needs the installed fish 1.3.5 coordinator (memory-transaction.js)',
  ));
};
if (fishContractPath) {
  const fishPackage = JSON.parse(readFileSync(path.join(fishLibDir, '..', 'package.json'), 'utf8'));
  assert.equal(fishPackage.version, '1.3.5', 'regression should run against the released fish 1.3.5');
}

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------
function makeDescriptor(receiptRef) {
  const ledger = [{ id: SESSION, channelId: OWNER_DESK, context: { channelId: OWNER_DESK } }];
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: `dsh-fish:${OWNER}`,
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: OWNER,
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => true,
    isPaused: () => false,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => id === SESSION,
    sessions: () => ledger.map((row) => ({ ...row })),
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r-fm12' }),
    transferStatus: () => receiptRef.current,
    sessionContext: () => ({ channelId: OWNER_DESK }),
    beforeMemoryStep: () => ({ channelId: OWNER_DESK }),
    contextForStep: (payload) => ({ channelId: OWNER_DESK, projection: payload?.projection ?? null }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
}

function insertSyntheticRecord(dbPath, id, gist) {
  const repo = new Repository(dbPath);
  try {
    const record = newCuriosityRecord({ id, now: T0, gist, herWords: `原话 ${id}` });
    delete record.evidenceIds;
    repo.insertRecord(record);
  } finally {
    repo.close();
  }
}

function recordIds(repo) {
  return repo.findRecords({}).map((record) => record.id).sort();
}

function inspectDb(dbPath) {
  const repo = new Repository(dbPath);
  try {
    return {
      ids: recordIds(repo),
      gists: Object.fromEntries(repo.findRecords({}).map((record) => [record.id, record.gist])),
    };
  } finally {
    repo.close();
  }
}

function canonicalDigest(repo) {
  const db = repo.getRawConnection();
  const out = {};
  for (const table of db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'am_%' ORDER BY name")
    .all()) {
    if (table.name === 'am_meta') continue;
    out[table.name] = db.prepare(`SELECT * FROM "${table.name}" ORDER BY rowid`).all();
  }
  return JSON.stringify(out);
}

function transferMetaKeys(repo) {
  return repo.getRawConnection()
    .prepare("SELECT key FROM am_meta WHERE key LIKE 'transfer.%' ORDER BY key")
    .all()
    .map((row) => row.key);
}

function execOnDb(dbPath, sql) {
  const repo = new Repository(dbPath);
  try {
    repo.getRawConnection().exec(sql);
  } finally {
    repo.close();
  }
}

// ---------------------------------------------------------------------------
// "default packaged entry": the same layout build-harness-pack.mjs produces
// (harness/dsh-plugin-associative-memory/index.mjs + src + migrations copied verbatim)
// ---------------------------------------------------------------------------
let worldSeq = 0;

async function buildPackagedEntry(t) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'fm12-pack-'));
  const pack = path.join(base, 'dsh-plugin-associative-memory');
  mkdirSync(pack, { recursive: true });
  cpSync(path.join(ROOT, 'harness', 'dsh-plugin-associative-memory'), pack, { recursive: true });
  cpSync(path.join(ROOT, 'src'), path.join(pack, 'src'), { recursive: true });
  cpSync(path.join(ROOT, 'migrations'), path.join(pack, 'migrations'), { recursive: true });

  // The plugin entry creates its own Repository and (FM-09, out of scope)
  // does not close it; capture the instance so the test can release the
  // SQLite handle during cleanup.
  const repoModule = await import(pathToFileURL(path.join(pack, 'src', 'storage', 'repository.mjs')).href);
  const captured = new Set();
  const originalGetRawConnection = repoModule.Repository.prototype.getRawConnection;
  repoModule.Repository.prototype.getRawConnection = function patchedGetRawConnection(...args) {
    captured.add(this);
    return originalGetRawConnection.apply(this, args);
  };
  const plugin = await import(pathToFileURL(path.join(pack, 'index.mjs')).href);
  t.after(() => {
    for (const repo of captured) {
      try { repo.close(); } catch { /* best effort */ }
    }
    try { rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* locked on Windows */ }
  });
  return { base, pack, plugin, captured };
}

function makePackagedWorld(t, entry, options = {}) {
  const dataDir = options.dataDir ?? path.join(entry.base, `data-${++worldSeq}`);
  const receiptRef = options.receiptRef ?? { current: null };
  const effects = [];
  const tools = new Map();
  const world = {
    dataDir, receiptRef, effects, tools, directory: null, provider: null, handle: null, disposed: false,
  };
  const directory = {
    manifest: { protocol: 'dsh.memory-integration', version: 1, consumer: 'dsh-fish' },
    registerProvider(provider) {
      world.provider = provider;
      return () => { world.unregistered = true; };
    },
  };
  world.directory = directory;
  const toolsService = {
    register(definition) {
      tools.set(definition.name, definition);
      return () => tools.delete(definition.name);
    },
  };
  const ctx = {
    logger: { info() {}, warn() {} },
    inject(deps, callback) {
      if (!deps.every((dep) => dep === 'fishMemory' || dep === 'tools')) return;
      callback({
        get: (key) => (key === 'fishMemory' ? directory : (key === 'tools' ? toolsService : undefined)),
        effect: (fn) => { effects.push(fn); },
      });
    },
    effect(fn) { effects.push(fn); },
    on() { return () => {}; },
    tools: toolsService,
  };
  entry.plugin.apply(ctx, options.config ?? { dataDir });
  const handle = world.provider.registerConsumer(makeDescriptor(receiptRef));
  const bound = handle.bindSession(SESSION, { channelId: OWNER_DESK });
  assert.equal(bound.ok, true, JSON.stringify(bound));
  world.handle = handle;
  world.dispose = () => {
    if (world.disposed) return;
    world.disposed = true;
    for (const fn of effects.reverse()) {
      try {
        const off = fn();
        if (typeof off === 'function') off();
      } catch { /* best effort */ }
    }
    try { world.provider.close(); } catch { /* best effort */ }
  };
  t.after(() => world.dispose());
  return world;
}

function makeDirectWorld(t, options = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fm12-direct-'));
  const dbPath = path.join(dir, 'fish.sqlite');
  const repo = new Repository(dbPath, { now: () => T0 });
  const receiptRef = options.receiptRef ?? { current: null };
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => T0,
    ...(options.sourceBackup ? { transferBackupDirectory: path.join(dir, 'transfer-backups') } : {}),
  });
  const handle = provider.registerConsumer(makeDescriptor(receiptRef));
  assert.equal(handle.bindSession(SESSION, { channelId: OWNER_DESK }).ok, true);
  const world = { dir, dbPath, repo, provider, handle, receiptRef };
  t.after(() => {
    try { provider.close(); } catch { /* best effort */ }
    try { repo.close(); } catch { /* best effort */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* locked */ }
  });
  return world;
}

// ===========================================================================
// FM-01
// ===========================================================================

fishTest('FM-01 default packaged entry: real fish 1.3.5 coordinator runs provider→native→provider and uses the default transfer backup directory', async (t) => {
  const entry = await buildPackagedEntry(t);
  const receiptRef1 = { current: null };
  const src = makePackagedWorld(t, entry, { receiptRef: receiptRef1 });
  const srcDbPath = path.join(src.dataDir, 'associative-memory.sqlite');
  insertSyntheticRecord(srcDbPath, RECORD_ID, GIST);

  const nativeRoot = path.join(entry.base, 'native-root');
  mkdirSync(nativeRoot, { recursive: true });
  writeFileSync(path.join(nativeRoot, ['events', 'jsonl'].join('.')), '');
  const native = nativeMemoryTransfer(nativeRoot, OWNER);

  // --- provider → native ---------------------------------------------------
  const commits1 = [];
  const coordRoot1 = path.join(entry.base, 'coord-provider-native');
  mkdirSync(coordRoot1, { recursive: true });
  const journal1 = await transferMemory({
    root: coordRoot1,
    from: PROVIDER_ID,
    to: 'native',
    source: src.handle.transfer,
    target: native,
    pause: async (journal) => { receiptRef1.current = journal; },
    commit: async (to) => { commits1.push(to); },
  });
  assert.equal(journal1.phase, 'complete');
  assert.equal(journal1.error, null);
  assert.equal(journal1.count, 1);
  assert.deepEqual(commits1, ['native']);

  // source.backup() wrote its verified file into the plugin's DEFAULT
  // dataDir/transfer-backups directory (no explicit config was passed).
  const defaultBackupDir = path.join(src.dataDir, 'transfer-backups');
  assert.equal(existsSync(defaultBackupDir), true);
  assert.equal(
    readdirSync(defaultBackupDir).filter((name) => name.startsWith('memory-transfer-') && name.endsWith('.json')).length,
    1,
  );

  // Simulate fish's completed receipt: the source journal then settles complete.
  receiptRef1.current = { ...receiptRef1.current, phase: 'complete' };
  assert.equal(src.handle.internal.transfer.status(SCOPE).phase, 'complete');

  const nativeSaved = JSON.parse(readFileSync(path.join(nativeRoot, 'daily-memory.json'), 'utf8'));
  assert.equal(nativeSaved.ownerId, OWNER);
  assert.equal(nativeSaved.snapshot.entries.length, 1);
  assert.equal(nativeSaved.snapshot.entries[0].id, RECORD_ID);

  // --- native → provider (reverse direction) ------------------------------
  const receiptRef2 = { current: null };
  const dst = makePackagedWorld(t, entry, { receiptRef: receiptRef2 });
  const commits2 = [];
  const coordRoot2 = path.join(entry.base, 'coord-native-provider');
  mkdirSync(coordRoot2, { recursive: true });
  const journal2 = await transferMemory({
    root: coordRoot2,
    from: 'native',
    to: PROVIDER_ID,
    source: native,
    target: dst.handle.transfer,
    pause: async (journal) => { receiptRef2.current = journal; },
    commit: async (to) => { commits2.push(to); },
  });
  assert.equal(journal2.phase, 'complete');
  assert.equal(journal2.error, null);
  assert.deepEqual(commits2, [PROVIDER_ID]);

  const dstDbPath = path.join(dst.dataDir, 'associative-memory.sqlite');
  const dstRepo = new Repository(dstDbPath);
  try {
    const rows = dstRepo.findRecords({});
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, RECORD_ID);
    assert.equal(rows[0].gist, GIST);
  } finally {
    dstRepo.close();
  }
  assert.equal(
    readdirSync(path.join(dst.dataDir, 'transfer-backups'))
      .filter((name) => name.startsWith('memory-transfer-') && name.endsWith('.json')).length,
    1,
  );
});

fishTest('FM-01 default packaged entry: transferBackupDirectory is configurable and the backup file is written there', async (t) => {
  const entry = await buildPackagedEntry(t);
  const dataDir = path.join(entry.base, 'data-custom-backup');
  const customDir = path.join(entry.base, 'custom-transfer-backups');
  const world = makePackagedWorld(t, entry, {
    dataDir,
    config: { dataDir, transferBackupDirectory: customDir },
  });
  insertSyntheticRecord(path.join(dataDir, 'associative-memory.sqlite'), RECORD_ID, GIST);
  const tx = 'tx-fm12-custom-backup-dir';
  assert.equal(world.handle.transfer.freeze({ ...SCOPE, transactionId: tx }).ok, true);
  const snapshot = world.handle.transfer.exportSnapshot(SCOPE);
  const backup = world.handle.transfer.backup(snapshot, tx, SCOPE);
  assert.equal(backup.ok, true, JSON.stringify(backup));
  assert.equal(backup.file.startsWith(customDir), true);
  assert.equal(existsSync(backup.file), true);
  assert.equal(existsSync(path.join(dataDir, 'transfer-backups')), false);
});

fishTest('FM-01 backup failure: source.backup throws at the fish boundary, coordinator does not commit or complete, and the same transaction retries to completion', async (t) => {
  const entry = await buildPackagedEntry(t);
  const receiptRef = { current: null };
  const src = makePackagedWorld(t, entry, { receiptRef });
  const dst = makePackagedWorld(t, entry, { receiptRef });
  insertSyntheticRecord(path.join(src.dataDir, 'associative-memory.sqlite'), RECORD_ID, GIST);

  // Make the default backup directory unusable: a regular file where the
  // directory must be created. (The plugin default is dataDir/transfer-backups.)
  const backupDir = path.join(src.dataDir, 'transfer-backups');
  writeFileSync(backupDir, 'not a directory');

  const coordRoot = path.join(entry.base, 'coord-backup-fail');
  mkdirSync(coordRoot, { recursive: true });
  const commits = [];
  const run = () => transferMemory({
    root: coordRoot,
    from: PROVIDER_ID,
    to: PROVIDER_ID,
    source: src.handle.transfer,
    target: dst.handle.transfer,
    pause: async (journal) => { receiptRef.current = journal; },
    commit: async (to) => { commits.push(to); },
  });

  await assert.rejects(run, (error) => {
    assert.equal(error.code, 'UNAVAILABLE');
    return true;
  });

  const failed = await memoryTransferStatus(coordRoot);
  assert.equal(failed.phase, 'prepared');
  assert.match(String(failed.error), /UNAVAILABLE/);
  assert.equal(commits.length, 0);
  const sourceStatus = src.handle.internal.transfer.status(SCOPE);
  assert.equal(sourceStatus.phase, 'prepared', JSON.stringify(sourceStatus).slice(0, 800));
  assert.equal(dst.handle.internal.transfer.status(SCOPE).phase, null);
  assert.equal(dst.handle.internal.transfer.status(SCOPE).journal, null);

  // Remove the obstruction and retry the SAME transaction after restart-like
  // re-entry: the journal is still prepared and the chain completes.
  rmSync(backupDir, { force: true });
  const journal = await run();
  assert.equal(journal.phase, 'complete');
  assert.equal(journal.error, null);
  assert.deepEqual(commits, [PROVIDER_ID]);
  const dstRepo = new Repository(path.join(dst.dataDir, 'associative-memory.sqlite'));
  try {
    assert.deepEqual(recordIds(dstRepo), [RECORD_ID]);
  } finally {
    dstRepo.close();
  }
});

fishTest('FM-01 removeSource failure: a STALE source throws, coordinator does not commit or complete, source retained; retry after reverting succeeds', async (t) => {
  const entry = await buildPackagedEntry(t);
  const receiptRef = { current: null };
  const src = makePackagedWorld(t, entry, { receiptRef });
  const dst = makePackagedWorld(t, entry, { receiptRef });
  const srcDbPath = path.join(src.dataDir, 'associative-memory.sqlite');
  insertSyntheticRecord(srcDbPath, RECORD_ID, GIST);

  const readRepo = new Repository(srcDbPath);
  let originalRecord;
  try {
    originalRecord = readRepo.getRecord(RECORD_ID);
  } finally {
    readRepo.close();
  }

  // Inject: change the source during the staged transfer, exactly once.
  let tampered = false;
  const sourceEndpoint = {
    ...src.handle.transfer,
    removeSource(snapshot, transactionId, input) {
      if (!tampered) {
        tampered = true;
        const repo = new Repository(srcDbPath);
        try {
          repo.updateRecord(RECORD_ID, { gist: 'changed during transfer', updatedAt: originalRecord.updatedAt });
        } finally {
          repo.close();
        }
      }
      return src.handle.transfer.removeSource(snapshot, transactionId, input);
    },
  };

  const coordRoot = path.join(entry.base, 'coord-remove-fail');
  mkdirSync(coordRoot, { recursive: true });
  const commits = [];
  const run = () => transferMemory({
    root: coordRoot,
    from: PROVIDER_ID,
    to: PROVIDER_ID,
    source: sourceEndpoint,
    target: dst.handle.transfer,
    pause: async (journal) => { receiptRef.current = journal; },
    commit: async (to) => { commits.push(to); },
  });

  await assert.rejects(run, (error) => {
    assert.equal(error.code, 'STALE');
    assert.match(error.message, /source memory changed during transfer/i);
    return true;
  });

  const failed = await memoryTransferStatus(coordRoot);
  assert.equal(failed.phase, 'staged');
  assert.match(String(failed.error), /STALE/);
  assert.equal(commits.length, 0);
  assert.equal(src.handle.internal.transfer.status(SCOPE).phase, 'backed-up');
  assert.equal(dst.handle.internal.transfer.status(SCOPE).phase, 'staged');
  assert.deepEqual(inspectDb(srcDbPath).ids, [RECORD_ID], 'source is retained on removeSource failure');
  assert.equal(inspectDb(srcDbPath).gists[RECORD_ID], 'changed during transfer');

  // Revert the injected change; the same transaction now retries to completion.
  const revertToOriginal = new Repository(srcDbPath);
  try {
    revertToOriginal.updateRecord(RECORD_ID, {
      gist: originalRecord.gist,
      updatedAt: originalRecord.updatedAt,
    });
  } finally {
    revertToOriginal.close();
  }
  const journal = await run();
  assert.equal(journal.phase, 'complete');
  assert.equal(journal.error, null);
  assert.deepEqual(commits, [PROVIDER_ID]);
  assert.deepEqual(inspectDb(srcDbPath).ids, []);
  assert.deepEqual(inspectDb(path.join(dst.dataDir, 'associative-memory.sqlite')).ids, [RECORD_ID]);
});

fishTest('FM-01 activate failure: a target write error throws, coordinator does not commit or complete, target journal stays staged; retry after removing the fault succeeds', async (t) => {
  const entry = await buildPackagedEntry(t);
  const receiptRef = { current: null };
  const src = makePackagedWorld(t, entry, { receiptRef });
  const dst = makePackagedWorld(t, entry, { receiptRef });
  insertSyntheticRecord(path.join(src.dataDir, 'associative-memory.sqlite'), RECORD_ID, GIST);
  const dstDbPath = path.join(dst.dataDir, 'associative-memory.sqlite');

  // Real SQLite write failure during the activation restore transaction.
  execOnDb(dstDbPath, "CREATE TRIGGER fm12_fail_activate BEFORE INSERT ON am_record BEGIN SELECT RAISE(ABORT, 'fm12 injected activation write failure'); END");

  const coordRoot = path.join(entry.base, 'coord-activate-fail');
  mkdirSync(coordRoot, { recursive: true });
  const commits = [];
  const run = () => transferMemory({
    root: coordRoot,
    from: PROVIDER_ID,
    to: PROVIDER_ID,
    source: src.handle.transfer,
    target: dst.handle.transfer,
    pause: async (journal) => { receiptRef.current = journal; },
    commit: async (to) => { commits.push(to); },
  });

  await assert.rejects(run, (error) => {
    assert.equal(error.code, 'UNAVAILABLE');
    assert.match(error.message, /fm12 injected activation write failure/);
    return true;
  });

  const failed = await memoryTransferStatus(coordRoot);
  assert.equal(failed.phase, 'source-removed');
  assert.match(String(failed.error), /fm12 injected activation write failure/);
  assert.equal(commits.length, 0);
  assert.equal(src.handle.internal.transfer.status(SCOPE).phase, 'source-removed');
  assert.equal(dst.handle.internal.transfer.status(SCOPE).phase, 'staged');
  assert.deepEqual(inspectDb(path.join(src.dataDir, 'associative-memory.sqlite')).ids, []);
  assert.deepEqual(inspectDb(dstDbPath).ids, [], 'failed activation rolled back: target still has no restored rows');

  execOnDb(dstDbPath, 'DROP TRIGGER fm12_fail_activate');
  const journal = await run();
  assert.equal(journal.phase, 'complete');
  assert.equal(journal.error, null);
  assert.deepEqual(commits, [PROVIDER_ID]);
  assert.deepEqual(inspectDb(dstDbPath).ids, [RECORD_ID]);
});

// ===========================================================================
// FM-02
// ===========================================================================

fishTest('FM-02 non-empty target is refused by default through the real coordinator: no commit, no complete, target data untouched', async (t) => {
  const receiptRef = { current: null };
  const src = makeDirectWorld(t, { sourceBackup: true, receiptRef });
  const dst = makeDirectWorld(t, { receiptRef }); // no transferBackupDirectory (in-db backup path)
  insertSyntheticRecord(src.dbPath, RECORD_ID, GIST);
  insertSyntheticRecord(dst.dbPath, ORIGINAL_ID, ORIGINAL_GIST);
  const dstBefore = canonicalDigest(dst.repo);

  const coordRoot = mkdtempSync(path.join(os.tmpdir(), 'fm12-coord-'));
  t.after(() => { try { rmSync(coordRoot, { recursive: true, force: true }); } catch { /* locked */ } });
  const commits = [];

  await assert.rejects(
    () => transferMemory({
      root: coordRoot,
      from: PROVIDER_ID,
      to: PROVIDER_ID,
      source: src.handle.transfer,
      target: dst.handle.transfer,
      pause: async (journal) => { receiptRef.current = journal; },
      commit: async (to) => { commits.push(to); },
    }),
    (error) => {
      assert.equal(error.code, 'STALE');
      assert.match(error.message, /target memory is not empty/i);
      return true;
    },
  );

  const failed = await memoryTransferStatus(coordRoot);
  assert.equal(failed.phase, 'prepared');
  assert.match(String(failed.error), /target memory is not empty/i);
  assert.equal(commits.length, 0);

  // The target was never adopted: no journal, no original-snapshot metadata,
  // unchanged canonical data. The source still retains its record.
  assert.equal(dst.handle.internal.transfer.status(SCOPE).phase, null);
  assert.equal(dst.handle.internal.transfer.status(SCOPE).journal, null);
  assert.equal(transferMetaKeys(dst.repo).filter((key) => key.startsWith('transfer.target-original.')).length, 0);
  assert.deepEqual(canonicalDigest(dst.repo), dstBefore);
  assert.deepEqual(recordIds(dst.repo), [ORIGINAL_ID]);
  assert.deepEqual(recordIds(src.repo), [RECORD_ID]);
});

fishTest('FM-02 explicit confirmation + no external backup directory: activation keeps target-original + incoming snapshots; after restart rollback restores the original target (not UNAVAILABLE)', async (t) => {
  const receiptRef = { current: null };
  const src = makeDirectWorld(t, { sourceBackup: true, receiptRef });
  const dst = makeDirectWorld(t, { receiptRef }); // no transferBackupDirectory
  insertSyntheticRecord(src.dbPath, RECORD_ID, GIST);
  insertSyntheticRecord(dst.dbPath, ORIGINAL_ID, ORIGINAL_GIST);
  const before = canonicalDigest(dst.repo);

  const tx = 'tx-fm12-overwrite-0001';
  receiptRef.current = { id: tx, from: PROVIDER_ID, to: PROVIDER_ID, phase: 'prepared' };
  assert.equal(src.handle.transfer.freeze({ ...SCOPE, transactionId: tx }).ok, true);
  const snapshot = src.handle.transfer.exportSnapshot(SCOPE);
  assert.equal(snapshot.entries.length, 1);
  assert.equal(src.handle.transfer.backup(snapshot, tx, SCOPE).ok, true);

  // Default: non-empty target refused before any target journal is written.
  assert.throws(
    () => dst.handle.transfer.backup(snapshot, tx),
    (error) => error.code === 'STALE' && /target memory is not empty/i.test(error.message),
  );
  assert.equal(dst.handle.internal.transfer.status(SCOPE).phase, null);
  assert.deepEqual(canonicalDigest(dst.repo), before);

  // Explicit owner confirmation allows the overwrite; the target's ORIGINAL
  // snapshot is persisted independently of the incoming snapshot.
  assert.equal(dst.handle.transfer.backup(snapshot, tx, { confirmOverwrite: true }).ok, true);
  assert.equal(dst.handle.transfer.stage(snapshot, tx).ok, true);
  assert.equal(src.handle.transfer.removeSource(snapshot, tx, SCOPE).ok, true);
  assert.equal(dst.handle.transfer.activate(tx).ok, true);
  assert.deepEqual(recordIds(dst.repo), [RECORD_ID]);

  const afterActivateKeys = transferMetaKeys(dst.repo);
  assert.equal(afterActivateKeys.filter((key) => key.startsWith('transfer.target-original.')).length, 1);
  assert.equal(afterActivateKeys.filter((key) => key.startsWith('transfer.backup.')).length, 1);

  // Restart: close the provider/repository and reopen the same SQLite file with
  // a fresh provider + handle (only the persisted am_meta rows carry state).
  dst.provider.close();
  dst.repo.close();
  const repo2 = new Repository(dst.dbPath, { now: () => T0 });
  const provider2 = createAssociativeMemoryProvider({ repository: repo2, now: () => T0 });
  const handle2 = provider2.registerConsumer(makeDescriptor(receiptRef));
  assert.equal(handle2.bindSession(SESSION, { channelId: OWNER_DESK }).ok, true);
  t.after(() => {
    try { provider2.close(); } catch { /* best effort */ }
    try { repo2.close(); } catch { /* best effort */ }
  });

  assert.equal(handle2.internal.transfer.status(SCOPE).phase, 'complete');
  const rolled = handle2.internal.transfer.rollback({ ...SCOPE, transactionId: tx });
  assert.equal(rolled.ok, true, JSON.stringify(rolled));
  assert.equal(rolled.code, undefined);
  assert.equal(rolled.phase, 'rolled-back');

  // The original target — not the incoming snapshot and not an error — is back.
  assert.deepEqual(recordIds(repo2), [ORIGINAL_ID]);
  assert.equal(repo2.getRecord(ORIGINAL_ID).gist, ORIGINAL_GIST);
  assert.deepEqual(canonicalDigest(repo2), before);
  assert.equal(handle2.internal.transfer.status(SCOPE).phase, 'rolled-back');
});
