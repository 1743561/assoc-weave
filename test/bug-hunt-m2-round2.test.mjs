/**
 * M2 round 2 — independent bug hunt probes.
 *
 * Scope: M2-02 transfer-service / handle.transfer, M2-04 local HTTP settings
 * UI + token, X-07 metrics validator, X docs. Only this file and
 * design/bug-hunt-m2-round2.md are new; source and old tests are untouched.
 *
 * Failing tests below are deliberate pre-fix repros (same convention as the
 * earlier bug-hunt rounds).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync as removeTree } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { newCuriosityRecord } from '../src/core/lifecycle.mjs';
import { createFishMemoryProvider, PROVIDER_ID } from '../src/provider/fish-memory-provider.mjs';
import { createFakeFishMemoryService } from '../src/contract/fake-fish-memory-service.mjs';
import { loadFishMemoryContract } from '../src/contract/fish-contract-loader.mjs';
import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { createTransferService } from '../src/services/transfer-service.mjs';
import { validateMetricEvent } from '../src/telemetry/metrics.mjs';

const loaded = await loadFishMemoryContract();
const contractTest = (name, fn) => {
  if (loaded) return test(name, fn);
  return test(name, () => assert.fail('M0 contract gate: real fish memory contract module is missing'));
};

const T0 = '2026-12-27T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const OWNER = { sessionId: 'desk-1', context: { channelId: OWNER_DESK } };
const SESSIONS = [
  { id: 'desk-1', channelId: OWNER_DESK },
  { id: 'group-1', channelId: 'group:g1' },
];

async function createHarness(t) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => T0 });
  t.after(() => repo.close());
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fm-bh-m2r2-'));
  t.after(() => removeTree(dir, { recursive: true, force: true }));
  let idSeq = 0;
  const provider = createFishMemoryProvider({
    repository: repo,
    now: () => T0,
    newId: (prefix) => `${prefix}_bh2_${++idSeq}`,
    transferBackupDirectory: path.join(dir, 'transfer-backups'),
  });
  t.after(() => provider.close());
  const service = await createFakeFishMemoryService({
    loaded,
    ownerId: 'bh2-owner',
    sessions: SESSIONS,
  });
  const unregister = service.registerProvider(provider);
  t.after(() => unregister());
  const handle = service.connect(PROVIDER_ID);
  const descriptor = service.descriptorFor(PROVIDER_ID);
  const requested = descriptor.requestConnection({ enabled: true });
  assert.equal(service.confirmConnectionByOwner(requested.requestId).ok, true);
  assert.equal(handle.bindSession('desk-1', { channelId: OWNER_DESK }).ok, true);
  return { repo, handle, service, descriptor, dir };
}

function addRecord(repo, id) {
  const record = newCuriosityRecord({
    id,
    now: T0,
    gist: `猫头鹰会记住饲养员的脸 ${id}`,
    herWords: `原话 ${id}`,
  });
  delete record.evidenceIds;
  repo.insertRecord(record);
  return id;
}

function ownerDescriptor(ownerId, sessionId) {
  const flags = { enabled: true, paused: false };
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: `dsh-fish:${ownerId}`,
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId,
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => flags.enabled,
    isPaused: () => flags.paused,
    setEnabled: (value) => {
      flags.enabled = Boolean(value);
      return Promise.resolve();
    },
    ownsSession: (id) => id === sessionId,
    sessions: () => [{ id: sessionId, channelId: OWNER_DESK, context: { channelId: OWNER_DESK } }],
    requestConnection: () => ({ ok: true, pending: false, status: { enabled: true, connected: true } }),
    transferStatus: () => null,
    sessionContext: () => ({ channelId: OWNER_DESK }),
    beforeMemoryStep: () => ({ channelId: OWNER_DESK }),
    contextForStep: (payload) => ({ channelId: OWNER_DESK, projection: payload?.projection ?? null }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
}

// ---------------------------------------------------------------------------
// BH-M2R2-01 (HIGH, functional): a fish-memory provider can never be the
// TARGET of a transfer. fish 1.3.5 lib/memory-transaction.js calls
// source.freeze() only (line 19) and then target.backup(snapshot, journal.id)
// / target.stage(snapshot, journal.id) with no ctx (lines 29,34). This
// provider's target-side service has no journal (nobody ever froze it), so
// both calls return STALE "transfer has not been frozen" — even though the
// owner-confirmed receipt from descriptor.transferStatus() authorises the
// target. => native→fish / fish→fish migrations cannot proceed at all.
// ---------------------------------------------------------------------------
test('BH M2R2-01: owner-confirmed TARGET backup/stage fail because only the source is ever frozen', () => {
  const repo = new Repository(openDb(':memory:'), { now: () => T0 });
  try {
    const tx = 'tx-target-0001';
    const receipt = { id: tx, from: 'native', to: PROVIDER_ID, phase: 'prepared' };
    const svc = createTransferService({
      repository: repo,
      ownerId: 'bh2-owner',
      providerId: PROVIDER_ID,
      transferStatus: () => receipt,
    });
    // What native's exportSnapshot() returns (fish lib/memory-portable.js):
    const nativeSnapshot = {
      schema: 'dsh.memory-snapshot',
      version: 1,
      ownerId: 'bh2-owner',
      entries: [{ id: 'mem-1', entry: { content: 'hello', title: 'hello' } }],
      assets: [],
      extensions: {},
      throughEventId: 'ev_1',
    };

    const b = svc.backup(nativeSnapshot, tx);
    const s = svc.stage(nativeSnapshot, tx);
    // Fixed: an owner-confirmed pending receipt + matching transactionId is
    // enough for the target's backup/stage (fish never calls target.freeze()).
    assert.equal(b.ok, true, JSON.stringify(b));
    assert.equal(s.ok, true, JSON.stringify(s));
    assert.equal(s.hash, b.hash);
    assert.equal(s.count, nativeSnapshot.entries.length);
  } finally {
    repo.close();
  }
});

// ---------------------------------------------------------------------------
// BH-M2R2-02 (MED): after a rollback the journal stays 'rolled-back' with the
// old transactionId. freeze() with no argument (fish's call style) prefers
// that old id over the NEW owner-confirmed receipt id, so the next transfer
// with a fresh fish journal id is rejected STALE forever.
// ---------------------------------------------------------------------------
test('BH M2R2-02: after rollback, freeze() (no arg) uses the rolled-back tx id and rejects the new receipt', () => {
  const repo = new Repository(openDb(':memory:'), { now: () => T0 });
  try {
    let receipt = { id: 'tx-old-0001', from: PROVIDER_ID, to: 'native', phase: 'prepared' };
    const svc = createTransferService({
      repository: repo,
      ownerId: 'bh2-owner',
      providerId: PROVIDER_ID,
      transferStatus: () => receipt,
    });
    assert.equal(svc.freeze().ok, true);
    assert.equal(svc.getJournal().transactionId, 'tx-old-0001');
    const rolled = svc.rollback('tx-old-0001', {});
    assert.equal(rolled.ok, true);
    assert.equal(rolled.phase, 'rolled-back');
    assert.equal(svc.isFrozen(), false);

    // fish removes its journal on abandon and starts the next transfer with a
    // brand new UUID; its freeze() call still passes no arguments.
    receipt = { id: 'tx-new-0002', from: PROVIDER_ID, to: 'native', phase: 'prepared' };
    const again = svc.freeze();
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.transactionId, 'tx-new-0002');
  } finally {
    repo.close();
  }
});

// ---------------------------------------------------------------------------
// BH-M2R2-03 (MED): the freeze gate is not applied by settings (nor by
// curiosityTouch / maintenance / contradiction / evidence / cleanup — all use
// gate.authorize directly). The owner can still delete a record while frozen;
// exportSnapshot has already hashed the pre-delete state, so removeSource then
// returns STALE and the transfer is stuck/source was mutated anyway.
// ---------------------------------------------------------------------------
contractTest('BH M2R2-03: settings.deleteRecord bypasses transfer-frozen and mutates the frozen source', async (t) => {
  const h = await createHarness(t);
  const recordId = 'rec_bh2_freeze_delete';
  addRecord(h.repo, recordId);

  const frozen = h.handle.transfer.freeze({ ...OWNER, transactionId: 'tx-bh2-freeze' });
  assert.equal(frozen.ok, true, JSON.stringify(frozen));
  const snapshot = h.handle.transfer.exportSnapshot(OWNER);
  assert.equal(snapshot.schema, 'dsh.memory-snapshot');

  // The shared gate denies ordinary writes while frozen.
  const denied = h.handle.write({
    ...OWNER,
    action: 'open_question',
    request: {
      opKey: 'bh2-write-while-frozen',
      herWords: '冻结期间不该开新题',
      whyInteresting: '测试',
      gap: { missing: '缺口' },
      whyNow: '现在',
    },
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, 'transfer-frozen');

  // settings-service also goes through the same shared (now transfer-frozen)
  // gate wrapper, not just handle.authorize.
  const del = h.handle.internal.settings.deleteRecord({
    ...OWNER,
    opKey: 'bh2-settings-delete-while-frozen',
    recordId,
  });
  assert.equal(del.ok, false, 'settings.deleteRecord must be denied while transfer-frozen');
  assert.notEqual(h.repo.getRecord(recordId).state, 'forgotten');
  assert.equal(h.handle.internal.transfer.status(OWNER).phase, 'prepared');

  assert.equal(h.handle.transfer.backup(snapshot, 'tx-bh2-freeze', OWNER).ok, true);
  assert.equal(h.handle.transfer.stage(snapshot, 'tx-bh2-freeze', OWNER).ok, true);
  const removed = h.handle.transfer.removeSource(snapshot, 'tx-bh2-freeze', OWNER);
  assert.equal(removed.ok, true, JSON.stringify(removed));
  const activated = h.handle.transfer.activate('tx-bh2-freeze', OWNER);
  assert.equal(activated.ok, true, JSON.stringify(activated));
  assert.equal(h.repo.getRecord(recordId).gist, `猫头鹰会记住饲养员的脸 ${recordId}`);
});

// ---------------------------------------------------------------------------
// BH-M2R2-04 (MED): transfer.current is repository-global and its ownerId is
// never checked. A second handle (descriptor B, different ownerId, same
// repository) is blocked by A's freeze and can rollback A's transfer via
// handleB.internal.transfer.rollback (auth only checks B's own Session Gate).
// ---------------------------------------------------------------------------
test('BH M2R2-04: a second owner handle on the same repository can rollback the first owner\'s frozen transfer', async (t) => {
  const repo = new Repository(openDb(':memory:'), { now: () => T0 });
  t.after(() => repo.close());
  const provider = createFishMemoryProvider({ repository: repo, now: () => T0 });
  t.after(() => provider.close());
  let seq = 0;
  const nextId = (prefix) => `${prefix}_bh2o_${++seq}`;
  // Distinguish the two consumers by their own descriptors only.
  const descA = ownerDescriptor('owner-a', 'desk-a');
  const descB = ownerDescriptor('owner-b', 'desk-b');
  const handleA = provider.registerConsumer(descA);
  const handleB = provider.registerConsumer(descB);
  assert.equal(handleA.bindSession('desk-a', { channelId: OWNER_DESK }).ok, true);
  assert.equal(handleB.bindSession('desk-b', { channelId: OWNER_DESK }).ok, true);
  const A = { sessionId: 'desk-a', context: { channelId: OWNER_DESK } };
  const B = { sessionId: 'desk-b', context: { channelId: OWNER_DESK } };

  const frozen = handleA.transfer.freeze({ ...A, transactionId: 'tx-owner-a-0001' });
  assert.equal(frozen.ok, true, JSON.stringify(frozen));
  assert.equal(handleA.internal === undefined, false);

  // owner B is NOT collateral-frozen by owner A's journal (owner-scoped).
  const deniedForB = await handleB.recall({ ...B, query: '猫头鹰', topK: 3 });
  assert.equal(deniedForB.ok, true);
  assert.notEqual(deniedForB.reason, 'transfer-frozen');

  // owner B cannot read or rollback A's journal through its own handle.
  const statusB = handleB.internal.transfer.status(B);
  assert.equal(statusB.ok, true);
  assert.equal(statusB.journal, null);
  const rolled = handleB.internal.transfer.rollback(B);
  assert.equal(rolled.ok, false);
  const after = handleA.internal.transfer.status(A);
  assert.equal(after.phase, 'prepared');
  assert.equal(after.journal.ownerId, 'owner-a');
  assert.equal(after.journal.transactionId, 'tx-owner-a-0001');
  assert.ok(nextId); // keep the deterministic id factory referenced
});

// ---------------------------------------------------------------------------
// BH-M2R2-05 (LOW): exportSnapshot can be skipped. A fresh journal has
// snapshotHash/contentHash = null, and backup() accepts any valid snapshot
// (it only compares when the journal hash is non-null), then writes the
// hashes itself. The full chain then completes without exportSnapshot.
// ---------------------------------------------------------------------------
contractTest('BH M2R2-05: freeze -> backup (no exportSnapshot) accepts an arbitrary snapshot and completes the chain', async (t) => {
  const h = await createHarness(t);
  addRecord(h.repo, 'rec_bh2_skip_export');
  const first = h.handle.transfer.freeze({ ...OWNER, transactionId: 'tx-skip-1' });
  assert.equal(first.ok, true);
  const snapshot = h.handle.transfer.exportSnapshot(OWNER);
  assert.equal(snapshot.schema, 'dsh.memory-snapshot');
  // Roll back through a raw service so the handle's post-rollback index
  // catch-up (which legitimately updates fm_meta index_* keys) does not make
  // the already-exported snapshot's contentHash stale for this probe.
  const raw = createTransferService({
    repository: h.repo,
    ownerId: 'bh2-owner',
    providerId: PROVIDER_ID,
    authorize: () => ({ allowed: true }),
  });
  assert.equal(raw.rollback('tx-skip-1', OWNER).ok, true);

  const second = h.handle.transfer.freeze({ ...OWNER, transactionId: 'tx-skip-2' });
  assert.equal(second.ok, true);
  const freshJournal = JSON.parse(h.repo.getMeta('transfer.current'));
  assert.equal(freshJournal.snapshotHash, null);
  assert.equal(freshJournal.contentHash, null);

  // No exportSnapshot for tx-skip-2: hand it the snapshot from tx-skip-1.
  const backup = h.handle.transfer.backup(snapshot, 'tx-skip-2', OWNER);
  if (backup.ok) {
    const staged = h.handle.transfer.stage(snapshot, 'tx-skip-2', OWNER);
    const removed = h.handle.transfer.removeSource(snapshot, 'tx-skip-2', OWNER);
    const activated = h.handle.transfer.activate('tx-skip-2', OWNER);
    assert.equal(staged.ok, true, JSON.stringify(staged));
    assert.equal(removed.ok, true, JSON.stringify(removed));
    assert.equal(activated.ok, true, JSON.stringify(activated));
  }

  assert.equal(
    backup.ok,
    false,
    'BH-M2R2-05: backup must require this transaction\'s exportSnapshot (journal.snapshotHash !== null); null hashes currently let any snapshot in',
  );
});

// ---------------------------------------------------------------------------
// BH-M2R2-06 (LOW): validateMetricEvent now enforces the dictionary's
// "at least one joinable id" and "enum fields only carry enum values, never
// prose" contract: no-join events and prose in enum fields are rejected.
// (Fixed in src/telemetry/metrics.mjs; assertions below cover the fix.)
// ---------------------------------------------------------------------------
test('BH M2R2-06: validateMetricEvent rejects an event with no join id and prose in enum fields', () => {
  const at = '2026-12-27T00:00:00.000Z';
  const noJoin = validateMetricEvent({ metric: 'write_gate_attempt', at });
  const prose = validateMetricEvent({
    metric: 'write_gate_attempt',
    at,
    recordId: 'rec_1',
    outcome: '她的原话：花生过敏',
    reason: 'gist：猫头鹰能认出饲养员的脸',
    via: '这不是枚举',
    entry: '也不是枚举',
  });
  assert.equal(noJoin.ok, false, 'BH-M2R2-06: dictionary §1 requires at least one join id or sampleId');
  assert.equal(prose.ok, false, 'BH-M2R2-06: enum fields must reject free text (dictionary §1 red line)');
  assert.equal(
    validateMetricEvent({ metric: 'write_gate_attempt', at, recordId: 'rec_1', outcome: 'passed' }).ok,
    true,
  );
});

// ---------------------------------------------------------------------------
// BH-M2R2-07 (LOW): the m2-04 report persisted a fixed owner token from a real
// run. The fix removes/rotates that credential: no real token literal may be
// committed to reports, README, CLI or server source, and the CLI must not
// print the tokenised URL (the token is supplied at runtime via env/--token).
// ---------------------------------------------------------------------------
test('BH M2R2-07: m2-04 report/README/CLI do not persist or print a fixed owner token', () => {
  const report = readFileSync(new URL('../design/m2-04-settings-report.md', import.meta.url), 'utf8');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const cli = readFileSync(new URL('../scripts/m2-04-settings-server.mjs', import.meta.url), 'utf8');
  const tokenLiteral = /\?token=[A-Za-z0-9_-]{16,}/;
  assert.equal(tokenLiteral.test(report), false, 'report must not persist a fixed token literal');
  assert.equal(tokenLiteral.test(readme), false, 'README must not persist a fixed token literal');
  assert.equal(report.includes('m2-04-ui-local-owner-token'), false, 'the old token prefix is gone');
  assert.equal(cli.includes('ui.urlWithToken'), false, 'CLI must not print the tokenised URL');
  assert.equal(cli.includes('M2_04_SETTINGS_TOKEN'), true, 'CLI takes the token from the environment');
  assert.equal(cli.includes('--token'), true, 'CLI also accepts an explicitly supplied token');
});
