/**
 * M0-05 residual: exercise the real provider's Session Gate, manifest and
 * status after release/dispose, and pin the real-DSH-host evidence.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { createAssociativeMemoryProvider, PROVIDER_ID } from '../src/provider/associative-memory-provider.mjs';
import { createFakeAssociativeMemoryService } from '../src/contract/fake-associative-memory-service.mjs';
import { loadAssociativeMemoryContract } from '../src/contract/fish-contract-loader.mjs';

const loaded = await loadAssociativeMemoryContract();
const contractTest = (name, fn) => {
  if (loaded) return test(name, fn);
  return test(name, () => assert.fail('M0 contract gate: real fish memory contract module is missing'));
};

const NOW = '2026-12-27T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSION = 'm0-gate-desk';
const scope = { channelId: OWNER_DESK };
const call = { sessionId: SESSION, context: scope };
const projection = {
  projectionVersion: 1,
  sessionId: SESSION,
  turnId: `${SESSION}:1`,
  generatedAt: NOW,
  sections: [{ name: 'fish:wake-now', order: 1, text: 'gate probe' }],
  context: [],
};

async function realProvider(t) {
  const repo = new Repository(openDb(':memory:'), { now: () => NOW });
  let seq = 0;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => NOW,
    newId: prefix => `${prefix}_m005_${++seq}`,
  });
  const service = await createFakeAssociativeMemoryService({
    loaded,
    ownerId: 'm0-gate-owner',
    paused: false,
    sessions: [{ id: SESSION, channelId: OWNER_DESK }],
  });
  const unregister = service.registerProvider(provider);
  const handle = service.connect(PROVIDER_ID);
  const descriptor = service.descriptorFor(PROVIDER_ID);
  t.after(() => {
    try { handle.dispose(); } catch {}
    try { unregister?.(); } catch {}
    try { repo.close(); } catch {}
  });
  const request = descriptor.requestConnection({ enabled: true });
  assert.equal(request.ok, true);
  assert.equal(service.confirmConnectionByOwner(request.requestId).ok, true);
  return { provider, service, handle, descriptor };
}

contractTest('M0-05 real provider: handle.manifest supplies fish runtime.status metadata', async (t) => {
  const { provider, handle, service } = await realProvider(t);
  assert.equal(handle.manifest, provider.manifest);
  assert.equal(handle.manifest.provider, PROVIDER_ID);
  assert.equal(handle.manifest.backend, PROVIDER_ID);
  assert.equal(handle.manifest.capabilities.length, 12);
  assert.deepEqual(handle.manifest.tools, ['assocmem_touch']);
  assert.equal(service.list()[0].connected, true);
  assert.equal(handle.status().connected, true);
});

contractTest('M0-05 real Gate after release: fish helper stays stale, every data path fails closed', async (t) => {
  const { handle, descriptor } = await realProvider(t);
  assert.equal((await handle.bindSession(SESSION, { ...scope, projection })).ok, true);
  const first = await handle.internal.projectForStep({
    ...call, projection, query: 'M0-05 gate residual',
  });
  assert.equal(first.ok, true);
  assert.equal(handle.__debug().gate.bound.length, 1);
  assert.equal(handle.__debug().projection.sessions, 1);
  assert.equal((await handle.recall({ ...call, query: 'q', topK: 5 })).ok, true);

  assert.deepEqual(handle.releaseSession(SESSION), { released: true });
  // This is a provider-level release only: fish's ledger still owns the
  // session and its read-only helpers still render the old owner:desk scope.
  assert.equal(descriptor.ownsSession(SESSION), true);
  assert.equal(descriptor.sessions().some(row => row.id === SESSION), true);
  assert.equal(descriptor.contextForStep({ agent: { session: { header: { id: SESSION } } } }).channelId, OWNER_DESK);

  const recall = await handle.recall({ ...call, query: 'q', topK: 5 });
  assert.equal(recall.ok, false);
  assert.equal(recall.reason, 'not-bound');
  assert.deepEqual(recall.errors, ['NOT_OWNER']);
  assert.deepEqual(recall.hits, []);
  assert.equal(await handle.read({ ...call, id: 'missing' }), null);
  const projected = await handle.internal.projectForStep({ ...call, projection, query: 'q' });
  assert.equal(projected.ok, false);
  assert.equal(projected.code, 'NOT_OWNER');
  assert.equal(projected.reason, 'not-bound');
  assert.deepEqual(projected.clues, []);
  assert.equal(handle.internal.getTurnContext(call), null);
  assert.equal(handle.internal.settings.getViewModel(call).code, 'NOT_OWNER');
  assert.equal(handle.internal.control.list(call).code, 'NOT_OWNER');
  assert.equal(handle.internal.maintenance.indexStatus(call).code, 'NOT_OWNER');
  assert.deepEqual(handle.__debug().gate.bound, []);
  assert.equal(handle.__debug().projection.sessions, 0);
  assert.equal(handle.__debug().projection.turns.length, 0);
  // connected is provider-connection state, not per-session authorization.
  assert.equal(handle.status().connected, true);

  // Only an explicit, re-authorized bind recovers.
  assert.equal((await handle.bindSession(SESSION, scope)).ok, true);
  assert.equal((await handle.recall({ ...call, query: 'q', topK: 5 })).ok, true);
});

contractTest('M0-05 real Gate after dispose: closed even while fish still owns/lists the session', async (t) => {
  const { handle, descriptor } = await realProvider(t);
  assert.equal((await handle.bindSession(SESSION, { ...scope, projection })).ok, true);
  handle.dispose();
  assert.equal(handle.status().connected, false);
  assert.equal(handle.__debug().disposed, true);
  assert.equal(handle.__debug().gate.bound.length, 0);
  assert.equal(handle.__debug().projection.sessions, 0);
  assert.equal(descriptor.ownsSession(SESSION), true);
  assert.equal(descriptor.sessions().some(row => row.id === SESSION), true);

  const bind = await handle.bindSession(SESSION, scope);
  assert.equal(bind.ok, false);
  assert.equal(bind.code, 'NOT_OWNER');
  assert.equal(bind.reason, 'disposed');
  const recall = await handle.recall({ ...call, query: 'q', topK: 5 });
  assert.equal(recall.ok, false);
  assert.equal(recall.reason, 'disposed');
  assert.deepEqual(recall.errors, ['NOT_OWNER']);
  assert.equal(await handle.read({ ...call, id: 'missing' }), null);
  const projected = await handle.internal.projectForStep({ ...call, projection, query: 'q' });
  assert.equal(projected.ok, false);
  assert.equal(projected.reason, 'disposed');
  assert.equal(handle.internal.settings.getViewModel(call).code, 'NOT_OWNER');
  assert.equal(handle.internal.control.list(call).code, 'NOT_OWNER');
});

test('M0-05 real-host evidence: actual provider manifest and release/dispose gate outcomes', () => {
  const report = JSON.parse(readFileSync(new URL('../fixtures/evidence/m0-05-gate/real-gate-report.json', import.meta.url)));
  assert.equal(report.ok, true);
  assert.equal(report.stage, 'done');
  assert.equal(report.error, null);
  assert.equal(report.compatibleProvider, true);
  assert.equal(report.ownerAfterConfirm.provider, 'associative-memory-m1');
  assert.equal(report.ownerAfterConfirm.capabilitiesCount, 12);
  assert.equal(report.handleManifestAfterConfirm.provider, 'associative-memory-m1');
  assert.equal(report.ownerAfterConfirm.providers[0].id, 'associative-memory-m1');
  assert.deepEqual(report.ownerAfterConfirm.providers[0].tools, ['assocmem_touch']);

  assert.equal(report.evaluate.allowedReads.recall.ok, true);
  assert.equal(report.evaluate.allowedReads.projectForStep.ok, true);
  assert.equal(report.evaluate.postReleaseHelpers.descriptorOwnsSession, true);
  assert.equal(report.evaluate.postReleaseHelpers.contextForStepChannel, 'owner:desk');
  assert.equal(report.evaluate.postReleaseHelpers.contextForStepTurnId, `${report.sessionId}:1`);
  assert.equal(report.evaluate.postReleaseGate.recall.ok, false);
  assert.equal(report.evaluate.postReleaseGate.recall.reason, 'not-bound');
  assert.equal(report.evaluate.postReleaseGate.read, null);
  assert.equal(report.evaluate.postReleaseGate.projectForStep.ok, false);
  assert.equal(report.evaluate.postReleaseGate.projectForStep.code, 'NOT_OWNER');
  assert.equal(report.evaluate.postReleaseGate.gateDebug.bound.length, 0);
  assert.equal(report.evaluate.postReleaseGate.projectionDebug.sessions, 0);
  assert.equal(report.evaluate.postReleaseGate.descriptorOwnsSession, true);
  assert.equal(report.evaluate.postReleaseGate.handleStatusAfterRelease.connected, true);

  assert.equal(report.evaluate.disposed.handleStatus.connected, false);
  assert.equal(report.evaluate.disposed.bind.reason, 'disposed');
  assert.equal(report.evaluate.disposed.recall.ok, false);
  assert.equal(report.evaluate.disposed.read, null);
  assert.equal(report.evaluate.disposed.projectForStep.ok, false);
  assert.equal(report.evaluate.disposed.descriptorStillOwns, true);
});

contractTest('M0-05 low: empty transfer.status needs live authorization before its no-journal success', async (t) => {
  const { handle } = await realProvider(t);
  assert.equal(handle.internal.transfer.status({}).ok, false);
  assert.equal(handle.internal.transfer.status({}).code, 'NOT_OWNER');
  assert.equal((await handle.bindSession(SESSION, scope)).ok, true);
  const allowed = handle.internal.transfer.status(call);
  assert.equal(allowed.ok, true);
  assert.equal(allowed.phase, null);
  assert.equal(allowed.journal, null);
  handle.releaseSession(SESSION);
  const afterRelease = handle.internal.transfer.status(call);
  assert.equal(afterRelease.ok, false);
  assert.equal(afterRelease.code, 'NOT_OWNER');
  handle.dispose();
  assert.equal(handle.internal.transfer.status(call).code, 'NOT_OWNER');
});

contractTest('M0-05 low: isGloballyPaused and schedulerStats require a live Gate and fail closed', async (t) => {
  const { handle } = await realProvider(t);
  assert.equal(handle.internal.control.isGloballyPaused(), false);
  assert.equal(handle.internal.control.isGloballyPaused(call), false);
  assert.equal(handle.internal.index.schedulerStats(), null);
  assert.equal((await handle.bindSession(SESSION, scope)).ok, true);
  assert.equal(handle.internal.index.schedulerStats(call).runs, 0);
  const paused = handle.internal.control.pauseGlobal({ ...call, opKey: 'm0-gate-pause' });
  assert.equal(paused.ok, true);
  assert.equal(handle.internal.control.isGloballyPaused(call), true);
  handle.releaseSession(SESSION);
  assert.equal(handle.internal.control.isGloballyPaused(call), false);
  assert.equal(handle.internal.control.isGloballyPaused(), false);
  assert.equal(handle.internal.index.schedulerStats(call), null);
  assert.equal(handle.internal.index.schedulerStats(), null);
});

contractTest('M0-05 low: settings.isGloballyPaused requires a live Gate and fails closed after release/dispose', async (t) => {
  const { handle } = await realProvider(t);
  assert.equal(handle.internal.settings.isGloballyPaused(), false);
  assert.equal(handle.internal.settings.isGloballyPaused(call), false);
  assert.equal((await handle.bindSession(SESSION, scope)).ok, true);
  assert.equal(handle.internal.settings.getViewModel(call).ok, true);
  const paused = handle.internal.control.pauseGlobal({ ...call, opKey: 'm0-gate-settings-pause' });
  assert.equal(paused.ok, true);
  assert.equal(handle.internal.settings.isGloballyPaused(call), true);
  assert.equal(handle.internal.settings.isGloballyPaused(), false);
  handle.releaseSession(SESSION);
  assert.equal(handle.internal.settings.isGloballyPaused(call), false);
  assert.equal(handle.internal.settings.isGloballyPaused(), false);
  handle.dispose();
  assert.equal(handle.internal.settings.isGloballyPaused(call), false);
});
