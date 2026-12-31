/**
 * FM-09 / FM-10 / FM-11 regressions.
 *
 * FM-09: the packaged plugin entry owns the Repository it creates and must
 * close it after unregistering + draining pending index work (and on startup
 * failure). FM-10: provider dispose must remove the handle + recall bridge
 * from the live sets while keeping cumulative counters. FM-11: synced
 * getStatus() must not run the full analyzeIndex() diff, and the projection
 * touch telemetry must use a bounded narrow-field sample instead of SELECT *.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { createIndexer } from '../src/indexer/indexer.mjs';
import { createRecallService } from '../src/services/recall-service.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { openDb } from '../src/storage/sqlite.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = '2027-04-01T09:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSION = 'fm911-desk';

function makeDescriptor(suffix = 'base') {
  const session = `fm911-session-${suffix}`;
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: `dsh-fish:fm911-${suffix}`,
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: `fm911-owner-${suffix}`,
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => true,
    isPaused: () => false,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => id === session,
    sessions: () => [{ id: session, channelId: OWNER_DESK }],
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r-fm911' }),
    transferStatus: () => null,
    sessionContext: () => ({ channelId: OWNER_DESK }),
    beforeMemoryStep: () => ({ channelId: OWNER_DESK }),
    contextForStep: (payload) => ({ channelId: OWNER_DESK, projection: payload?.projection ?? null }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
}

function memoryRepo(t) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  return { db, repo };
}

function makeRecord(index, overrides = {}) {
  return {
    id: `rec_fm911_${index}`,
    kind: 'semantic',
    entry: 'curiosity',
    domain: 'world',
    gist: `渡鸦 能记住人脸 合成回归记录 ${index}`,
    herWords: `合成原话 ${index}`,
    confidence: 0.5,
    importance: 0.5,
    storageStrength: 0.5,
    retrievalStrength: 1.0,
    state: 'provisional',
    validFrom: '2026-12-01T00:00:00.000Z',
    scope: OWNER_DESK,
    curiosityState: 'fresh',
    lastTouchedAt: NOW,
    touchCount: 0,
    touchKinds: [],
    policyVersion: 'test',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// FM-09 — packaged plugin entry owns/closes its Repository
// ---------------------------------------------------------------------------

async function buildPackagedEntry(t) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'fm911-pack-'));
  const pack = path.join(base, 'dsh-plugin-associative-memory');
  mkdirSync(pack, { recursive: true });
  cpSync(path.join(ROOT, 'harness', 'dsh-plugin-associative-memory'), pack, { recursive: true });
  cpSync(path.join(ROOT, 'src'), path.join(pack, 'src'), { recursive: true });
  cpSync(path.join(ROOT, 'migrations'), path.join(pack, 'migrations'), { recursive: true });

  // The packaged copy has its own Repository module instance. Capture every
  // instance created by the entry so the test can observe isOpen after close.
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
    try { rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* locked */ }
  });
  return { base, pack, plugin, captured };
}

function makeHost() {
  const host = {
    effects: [],
    tools: new Map(),
    provider: null,
    unregistered: 0,
    directory: null,
    ctx: null,
  };
  const directory = {
    manifest: { protocol: 'dsh.memory-integration', version: 1, consumer: 'dsh-fish' },
    registerProvider(provider) {
      host.provider = provider;
      return () => { host.unregistered += 1; };
    },
  };
  const toolsService = {
    register(definition) {
      host.tools.set(definition.name, definition);
      return () => host.tools.delete(definition.name);
    },
  };
  host.directory = directory;
  host.ctx = {
    logger: { info() {}, warn() {} },
    inject(deps, callback) {
      callback({
        get: (key) => (key === 'fishMemory'
          ? directory
          : (key === 'tools' ? toolsService : undefined)),
        effect: (fn) => { host.effects.push(fn); },
      });
    },
    effect(fn) { host.effects.push(fn); },
    on() { return () => {}; },
    tools: toolsService,
  };
  // Mimic Cordis cleanup: call each effect callback to get its disposer and
  // call/await that disposer. No caching so a second cleanup re-invokes the
  // same disposer (the repeated-unload case).
  host.cleanup = async () => {
    for (const fn of [...host.effects].reverse()) {
      try {
        const off = fn();
        if (typeof off === 'function') await off();
      } catch { /* best effort */ }
    }
  };
  return host;
}

test('FM-09: normal and repeated unload close the entry-opened Repository', async (t) => {
  const entry = await buildPackagedEntry(t);
  const dataDir = path.join(entry.base, 'data-normal');
  const host = makeHost();
  entry.plugin.apply(host.ctx, { dataDir });

  assert.equal(entry.captured.size, 1);
  const [repository] = [...entry.captured];
  assert.equal(repository.isOpen, true);
  assert.equal(host.provider.__debug().repositoryOpen, true);
  assert.equal(host.unregistered, 0);

  await host.cleanup();
  assert.equal(host.unregistered, 1, 'unregister runs once');
  assert.equal(host.provider.__debug().closed, true);
  assert.equal(host.provider.__debug().repositoryOpen, false);
  assert.equal(repository.isOpen, false, 'entry closes the Repository it opened');

  // Repeated unload is idempotent: same provider stays closed, no double count
  // and no exception from the second pass.
  await host.cleanup();
  await host.cleanup();
  assert.equal(host.unregistered, 1);
  assert.equal(host.provider.__debug().closed, true);
  assert.equal(host.provider.__debug().repositoryOpen, false);
  assert.equal(repository.isOpen, false);
});

test('FM-09: startup failure after opening the Repository closes it and rethrows', async (t) => {
  const entry = await buildPackagedEntry(t);
  const host = makeHost();
  const cfg = { dataDir: path.join(entry.base, 'data-startup-fail') };
  // Read after Repository + provider creation, so this forces the entry's
  // post-open failure path.
  Object.defineProperty(cfg, 'hostPolicy', {
    enumerable: true,
    get() { throw new Error('fm911 startup boom'); },
  });

  assert.throws(() => entry.plugin.apply(host.ctx, cfg), /fm911 startup boom/);
  assert.equal(entry.captured.size, 1);
  for (const repo of entry.captured) {
    assert.equal(repo.isOpen, false, 'no SQLite connection left open after failed startup');
  }
  assert.equal(host.provider, null, 'provider registration was never reached');
});

test('FM-09: five consecutive hot reloads leave every old Repository closed', async (t) => {
  const entry = await buildPackagedEntry(t);
  const dataDir = path.join(entry.base, 'data-hot-reload');
  for (let cycle = 0; cycle < 5; cycle += 1) {
    const host = makeHost();
    entry.plugin.apply(host.ctx, { dataDir });
    assert.equal(host.provider.__debug().repositoryOpen, true, `cycle ${cycle} open`);
    assert.equal(host.provider.__debug().closed, false, `cycle ${cycle} live`);
    await host.cleanup();
    assert.equal(host.provider.__debug().repositoryOpen, false, `cycle ${cycle} closed`);
    assert.equal(host.provider.__debug().closed, true, `cycle ${cycle} provider closed`);
  }
  assert.equal(entry.captured.size, 5);
  for (const repo of entry.captured) assert.equal(repo.isOpen, false);
});

test('FM-09: unload drains a pending deferred index catch-up before closing SQLite', async (t) => {
  const entry = await buildPackagedEntry(t);
  const dataDir = path.join(entry.base, 'data-drain');
  const host = makeHost();
  entry.plugin.apply(host.ctx, { dataDir });
  const provider = host.provider;
  const session = 'fm911-session-drain';
  const descriptor = makeDescriptor('drain');
  const handle = provider.registerConsumer(descriptor);
  assert.equal(handle.bindSession(session, { channelId: OWNER_DESK }).ok, true);
  const scope = { sessionId: session, context: { channelId: OWNER_DESK } };

  const opened = handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: 'fm911-drain-open',
      herWords: '渡鸦真的记得住人脸吗？我想知道能记多久。',
      whyInteresting: '想知道渡鸦记忆',
      gap: { known: ['会认人'], missing: '能记多久', guesses: [] },
      whyNow: 'FM-09 drain test',
    },
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const appraised = handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: {
      opKey: 'fm911-drain-appraise',
      questionId: opened.questionId,
      herWords: '原来能记好几年',
      curious: true,
      decision: 'commit',
      candidate: { kind: 'semantic', gist: '渡鸦能记住人脸 FM-09 排空测试' },
    },
  });
  assert.equal(appraised.ok, true, JSON.stringify(appraised));
  const before = handle.internal.index.schedulerStats(scope);
  assert.equal(before.pending, true);
  assert.equal(before.scheduled, true);

  await host.cleanup();
  assert.equal(provider.__debug().repositoryOpen, false);
  assert.equal(provider.__debug().closed, true);

  // Reopen the same database: the pending catch-up must have committed its
  // FTS row BEFORE the entry closed the connection.
  const reopened = new Repository(path.join(dataDir, 'associative-memory.sqlite'), { now: () => NOW });
  try {
    const row = reopened.getRawConnection()
      .prepare('SELECT COUNT(*) AS n FROM record_index_fts WHERE record_id = ?')
      .get(appraised.recordId);
    assert.equal(row.n, 1, 'pending index drain completed before the DB closed');
  } finally {
    reopened.close();
  }
});

// ---------------------------------------------------------------------------
// FM-10 — provider dispose releases handle + recall bridge references
// ---------------------------------------------------------------------------

test('FM-10: 30 register/dispose cycles return the live sets to baseline and keep counters', (t) => {
  const { repo } = memoryRepo(t);
  const provider = createAssociativeMemoryProvider({ repository: repo, now: () => NOW });
  t.after(() => provider.close());
  const baseline = provider.registerConsumer(makeDescriptor('base'));
  assert.equal(provider.__debug().handles, 1);

  for (let i = 0; i < 30; i += 1) {
    const handle = provider.registerConsumer(makeDescriptor(`loop-${i}`));
    handle.dispose();
  }
  let debug = provider.__debug();
  assert.equal(debug.registrations, 31);
  assert.equal(debug.handles, 1, 'only the still-live handle remains');
  assert.equal(debug.recallBridges.length, 1, 'only the live bridge remains');
  assert.equal(debug.disposedHandles, 30, 'cumulative dispose count is kept');
  assert.equal(debug.disposedRecallBridges, 30);
  assert.equal(debug.recall !== null, true, 'debug recall points at the live bridge');

  baseline.dispose();
  baseline.dispose();
  debug = provider.__debug();
  assert.equal(debug.handles, 0);
  assert.equal(debug.recallBridges.length, 0);
  assert.equal(debug.recall, null);
  assert.equal(debug.disposedHandles, 31, 'repeat dispose must not double count');
  assert.equal(debug.disposedRecallBridges, 31);
});

test('FM-10: provider.close also empties the live sets of the remaining handles', (t) => {
  const { repo } = memoryRepo(t);
  const provider = createAssociativeMemoryProvider({ repository: repo, now: () => NOW });
  provider.registerConsumer(makeDescriptor('a'));
  provider.registerConsumer(makeDescriptor('b'));
  assert.equal(provider.__debug().handles, 2);
  assert.equal(provider.__debug().recallBridges.length, 2);

  provider.close();
  const debug = provider.__debug();
  assert.equal(debug.closed, true);
  assert.equal(debug.handles, 0);
  assert.equal(debug.recallBridges.length, 0);
  assert.equal(debug.disposedHandles, 2);
  assert.equal(debug.disposedRecallBridges, 2);
});

// ---------------------------------------------------------------------------
// FM-11 — cheap pending check + bounded narrow telemetry
// ---------------------------------------------------------------------------

test('FM-11: synced getStatus uses the dirty queue without scanning am_record; anomalies fall back', (t) => {
  const { db, repo } = memoryRepo(t);
  repo.transaction(() => {
    for (let i = 0; i < 40; i += 1) repo.insertRecord(makeRecord(i));
  });
  const indexer = createIndexer({ repository: repo, now: () => NOW });
  assert.equal(indexer.catchUp().ok, true);

  let fullScans = 0;
  const originalPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    if (typeof sql === 'string' && /FROM am_record\s+ORDER BY id/i.test(sql)) fullScans += 1;
    return originalPrepare(sql);
  };
  try {
    const clean = indexer.getStatus();
    assert.equal(clean.ok, true);
    assert.equal(clean.pending, 0);
    assert.equal(clean.indexed, 40);
    assert.equal(clean.metrics.pending_to_index, 0);
    assert.equal(clean.metrics.pending_to_remove, 0);
    assert.equal(fullScans, 0, 'synced getStatus must not call analyzeIndex()');

    // Touch-only updates are intentionally not in the dirty trigger's column
    // list: they must not turn every later recall into a canonical scan.
    repo.updateRecord('rec_fm911_0', {
      touchCount: 1,
      lastTouchedAt: NOW,
      updatedAt: NOW,
    });
    assert.equal(indexer.getStatus().pending, 0);
    assert.equal(fullScans, 0, 'touch-only update stays on the cheap path');

    // A canonical text commit enqueues one dirty id in the same transaction.
    repo.insertRecord(makeRecord(100, { gist: '渡鸦 刚提交 待索引记录', herWords: '新提交' }));
    const dirty = indexer.getStatus();
    assert.equal(dirty.pending, 1);
    assert.equal(dirty.pendingToIndex, null, 'exact split is unknown before the diff');
    assert.equal(fullScans, 0, 'dirty status reports the queue count without a full scan');

    assert.equal(indexer.catchUp().ok, true);
    fullScans = 0;
    assert.equal(indexer.getStatus().pending, 0);
    assert.equal(fullScans, 0);

    // A corrupt/out-of-band FTS count mismatch is an anomaly: getStatus must
    // notice it and run the authoritative full diff.
    db.prepare('DELETE FROM record_index_fts WHERE record_id = ?').run('rec_fm911_0');
    const damaged = indexer.getStatus();
    assert.equal(fullScans, 1, 'count mismatch falls back to analyzeIndex()');
    assert.equal(damaged.pending, 1);
    assert.equal(damaged.ok, true);
  } finally {
    db.prepare = originalPrepare;
  }
});

test('FM-11: cheap pending status keeps immediate recall and deleted-record correctness', (t) => {
  const { repo } = memoryRepo(t);
  repo.insertRecord(makeRecord(1, { gist: '渡鸦 老记录 已经在索引里' }));
  const indexer = createIndexer({ repository: repo, now: () => NOW });
  assert.equal(indexer.catchUp().ok, true);
  assert.equal(indexer.getStatus().pending, 0);

  const recall = createRecallService({
    store: repo,
    now: () => NOW,
    indexer,
    authorize: () => true,
    isEnabled: () => true,
    isPaused: () => false,
    sanitizeMemory: (value) => value,
  });
  const request = { sessionId: SESSION, context: { channelId: OWNER_DESK }, query: '渡鸦', topK: 10 };

  // Commit a new record after the last index pass: the FTS table is stale but
  // the dirty queue makes recall union the canonical scan immediately.
  repo.insertRecord(makeRecord(2, { gist: '渡鸦 刚提交的新记录', herWords: '刚提交 原话' }));
  assert.equal(indexer.getStatus().pending, 1);
  const afterCommit = recall.recall(request);
  assert.equal(afterCommit.ok, true);
  assert.ok(afterCommit.hits.some((hit) => hit.record.id === 'rec_fm911_2'),
    'committed record must be recallable before catchUp');

  // Delete/forget the record and tombstone it, again without waiting for the
  // index pass: the stale FTS candidate must never be returned.
  repo.updateRecord('rec_fm911_2', { state: 'forgotten', gist: '', herWords: null });
  repo.insertTombstone({ recordId: 'rec_fm911_2', action: 'forget', at: NOW, reasonHash: null });
  assert.ok(indexer.getStatus().pending >= 1);
  const afterDelete = recall.recall(request);
  assert.equal(afterDelete.ok, true);
  assert.equal(afterDelete.hits.some((hit) => hit.record.id === 'rec_fm911_2'), false);
  assert.equal(indexer.search('渡鸦').hits.some((hit) => hit.recordId === 'rec_fm911_2'), false);

  assert.equal(indexer.catchUp().ok, true);
  assert.equal(indexer.getStatus().pending, 0);
  assert.equal(recall.recall(request).hits.some((hit) => hit.record.id === 'rec_fm911_2'), false);
});

test('FM-11: projection touch telemetry reads a bounded narrow sample, not every record', async (t) => {
  const { repo } = memoryRepo(t);
  repo.transaction(() => {
    for (let i = 0; i < 60; i += 1) repo.insertRecord(makeRecord(i));
  });

  const narrow = repo.findRecordTouchFields({ limit: 24, offset: 0 });
  assert.equal(narrow.length, 24);
  assert.deepEqual(
    Object.keys(narrow[0]).sort(),
    ['curiosityState', 'id', 'lastTouchedAt', 'touchCount', 'touchKinds'],
    'telemetry read must not return gist/herWords or other record fields',
  );
  const secondWindow = repo.findRecordTouchFields({ limit: 24, offset: 24 }).map((row) => row.id);
  assert.equal(secondWindow.some((id) => narrow.some((row) => row.id === id)), false,
    'rowid window advances so the sample rotates');

  let narrowReads = 0;
  const originalNarrow = repo.findRecordTouchFields.bind(repo);
  repo.findRecordTouchFields = (options) => {
    narrowReads += 1;
    return originalNarrow(options);
  };

  const provider = createAssociativeMemoryProvider({ repository: repo, now: () => NOW, indexer: null });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(makeDescriptor('telemetry'));
  const session = 'fm911-session-telemetry';
  assert.equal(handle.bindSession(session, { channelId: OWNER_DESK }).ok, true);
  const scope = { sessionId: session, context: { channelId: OWNER_DESK } };

  for (let i = 0; i < 3; i += 1) {
    const projected = await handle.internal.projectForStep({
      ...scope,
      query: '渡鸦',
      mode: 'companion',
      turnId: `fm911-turn-${i}`,
      projection: { turnId: `fm911-turn-${i}`, sections: [], context: [] },
    });
    assert.equal(projected.ok, true, JSON.stringify(projected));
  }

  const snapshot = handle.internal.metrics({ ...scope });
  assert.equal(snapshot.ok, true);
  const checks = snapshot.events.filter((event) => event.metric === 'touch_side_effects_check');
  assert.equal(checks.length, 3);
  for (const check of checks) {
    assert.equal(check.outcome, 'ok');
    assert.ok(check.value > 0 && check.value <= 24,
      `telemetry must check a bounded sample, got ${check.value} of 60 records`);
  }
  assert.equal(narrowReads, 6, 'one narrow before-read + one same-id after-read per projection');
  for (const event of checks) {
    assert.equal('gist' in event, false);
    assert.equal('herWords' in event, false);
  }
});

test('FM-11 BH4: control-plane forget/retract reconcile the index synchronously', (t) => {
  const { repo } = memoryRepo(t);
  repo.insertRecord(makeRecord(1, { gist: '渡鸦 控制面遗忘 记录' }));
  repo.insertRecord(makeRecord(2, { gist: '渡鸦 控制面撤回 记录' }));
  const indexer = createIndexer({ repository: repo, now: () => NOW });
  assert.equal(indexer.catchUp().ok, true);
  const provider = createAssociativeMemoryProvider({ repository: repo, now: () => NOW, indexer });
  t.after(() => provider.close());

  const handle = provider.registerConsumer(makeDescriptor('bh4'));
  const session = 'fm911-session-bh4';
  assert.equal(handle.bindSession(session, { channelId: OWNER_DESK }).ok, true);
  const scope = { sessionId: session, context: { channelId: OWNER_DESK } };
  assert.equal(indexer.getStatus().pending, 0);

  const forgot = handle.internal.control.deleteRecord({
    ...scope,
    opKey: 'fm911-bh4-forget',
    recordId: 'rec_fm911_1',
  });
  assert.equal(forgot.ok, true, JSON.stringify(forgot));
  assert.equal(indexer.getStatus().pending, 0,
    'forget must reconcile the dirty queue before returning');

  // With one other hit still in the index, recall must use the indexer path
  // only — a pending > 0 would force the full canonical-scan union.
  const recall = createRecallService({
    store: repo,
    now: () => NOW,
    indexer,
    authorize: () => true,
    isEnabled: () => true,
    isPaused: () => false,
    sanitizeMemory: (value) => value,
  });
  let fullScans = 0;
  const originalFindRecords = repo.findRecords.bind(repo);
  repo.findRecords = (filter) => {
    fullScans += 1;
    return originalFindRecords(filter);
  };
  let out;
  try {
    out = recall.recall({ ...scope, query: '渡鸦', topK: 10 });
  } finally {
    repo.findRecords = originalFindRecords;
  }
  assert.equal(out.ok, true);
  assert.equal(out.indexPending, 0);
  assert.equal(out.candidateSource, 'indexer');
  assert.equal(fullScans, 0, 'forget must not leave recall on the union-scan path');
  assert.equal(out.hits.some((hit) => hit.record.id === 'rec_fm911_1'), false);

  const retracted = handle.internal.control.retractRecord({
    ...scope,
    opKey: 'fm911-bh4-retract',
    recordId: 'rec_fm911_2',
  });
  assert.equal(retracted.ok, true, JSON.stringify(retracted));
  assert.equal(indexer.getStatus().pending, 0,
    'retract must reconcile the dirty queue before returning');
});

test('FM-11 BH4: settings reviewAnchor retract reconciles the index synchronously', async (t) => {
  const { repo } = memoryRepo(t);
  const provider = createAssociativeMemoryProvider({ repository: repo, now: () => NOW });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(makeDescriptor('review'));
  const session = 'fm911-session-review';
  assert.equal(handle.bindSession(session, { channelId: OWNER_DESK }).ok, true);
  const scope = { sessionId: session, context: { channelId: OWNER_DESK } };

  const written = handle.write({
    ...scope,
    action: 'record_anchor',
    request: {
      opKey: 'fm911-review-anchor',
      anchorKind: 'preference',
      gist: '约定：每周日整理书架。',
      anchorSourceRef: 'owner-msg:fm911-review-anchor',
      ownerConfirmed: true,
      reviewAt: '2028-03-02T09:00:00.000Z',
    },
  });
  assert.equal(written.ok, true, JSON.stringify(written));
  await handle.internal.index.whenIdle();
  assert.equal(handle.internal.index.status(scope).pending, 0);

  const retracted = handle.internal.settings.reviewAnchor({
    ...scope,
    opKey: 'fm911-review-retract',
    recordId: written.recordId,
    decision: 'retract',
  });
  assert.equal(retracted.ok, true, JSON.stringify(retracted));
  assert.equal(handle.internal.index.status(scope).pending, 0,
    'settings reviewAnchor retract must reconcile through the shared control service');
});

test('FM-11: getStatus reads only index_* am_meta, never large ledger/snapshot values', (t) => {
  const { db, repo } = memoryRepo(t);
  repo.insertRecord(makeRecord(1));
  const indexer = createIndexer({ repository: repo, now: () => NOW });
  assert.equal(indexer.catchUp().ok, true);

  const big = 'x'.repeat(200_000);
  repo.setMeta('event_ledger.v1:big-body', big);
  repo.setMeta('transfer.backup.big-snapshot', big);

  let metaBytesRead = 0;
  let metaQueries = 0;
  const originalPrepare = db.prepare.bind(db);
  db.prepare = (sql, ...rest) => {
    const statement = originalPrepare(sql, ...rest);
    if (typeof sql === 'string' && /FROM am_meta\b/.test(sql)) {
      metaQueries += 1;
      const originalAll = statement.all.bind(statement);
      statement.all = (...args) => {
        const rows = originalAll(...args);
        for (const row of rows) metaBytesRead += String(row?.value ?? '').length;
        return rows;
      };
    }
    return statement;
  };
  try {
    const status = indexer.getStatus();
    assert.equal(status.ok, true);
    assert.equal(status.pending, 0);
    assert.ok(metaQueries > 0, 'getStatus still reads its index_* metadata');
    assert.ok(metaBytesRead < 4096,
      `getStatus must not materialise non-index am_meta values (read ${metaBytesRead} chars)`);
  } finally {
    db.prepare = originalPrepare;
  }
});
