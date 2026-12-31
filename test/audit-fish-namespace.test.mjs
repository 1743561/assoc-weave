/** Independent audit: fish identity partitioning, workspace exclusion, privacy races. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Repository } from '../src/storage/repository.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { newCuriosityRecord } from '../src/core/lifecycle.mjs';
import { installHostBridge } from '../src/plugin/host-bridge.mjs';
import { createFishHostPolicy } from '../src/plugin/fish-host-policy.mjs';
import { findAssociativeMemoryContractPath } from '../src/contract/fish-contract-loader.mjs';

const NOW = '2026-12-31T00:00:00.000Z';
const DESK = 'owner:desk';
const SCOPE = { sessionId: 'fish-session', context: { channelId: DESK } };
function descriptor(id, ownerId, sessions = [SCOPE.sessionId]) {
  return {
    id, ownerId, label: 'compatible-fish', protocol: 'dsh.memory-integration', versionRange: 1,
    version: '1.3.5', requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => true, isPaused: () => false, setEnabled: async () => {},
    ownsSession: (sid) => sessions.includes(sid),
    sessions: () => sessions.map((sid) => ({ id: sid, context: { channelId: DESK } })),
    sessionContext: (sid) => ({ channelId: sessions.includes(sid) ? DESK : `session:${sid}` }),
    requestConnection: () => ({ ok: true }), transferStatus: () => null,
    beforeMemoryStep: () => {}, contextForStep: () => ({ channelId: DESK }),
    sanitizeMemory: (s) => s, acceptHuman: (message) => message?.role === 'user' && message.source?.kind === 'user',
  };
}
function temp(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fm-audit-namespace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function event(handle, id, text, context = SCOPE.context) {
  return handle.project({ ...SCOPE, context, eventId: id, kind: 'told', text, occurredAt: NOW });
}
function attach(provider, desc) {
  const handle = provider.registerConsumer(desc);
  assert.equal(handle.bindSession(SCOPE.sessionId, SCOPE.context).ok, true);
  return handle;
}

test('AUD-01: distinct owner or identity gets physically separate records, indexes, ledger, control and transfer', async (t) => {
  const dir = temp(t);
  const filename = path.join(dir, 'memory.sqlite');
  const provider = createAssociativeMemoryProvider({ databasePath: filename, now: () => NOW, transferBackupDirectory: path.join(dir, 'backups') });
  t.after(() => provider.close());
  const a = attach(provider, descriptor('dsh-fish:one', 'owner-a'));
  const b = attach(provider, descriptor('dsh-fish:one', 'owner-b'));
  const c = attach(provider, descriptor('dsh-fish:variant', 'owner-a'));
  const aRec = event(a, 'same-id', '绿色鹦鹉 alpha');
  const bRec = event(b, 'same-id', '蓝色灯塔 beta');
  const cRec = event(c, 'same-id', '紫色珊瑚 gamma');
  for (const [handle, own, foreign] of [[a,aRec,bRec],[b,bRec,cRec],[c,cRec,aRec]]) {
    await handle.internal.index.whenIdle();
    assert.ok(await handle.read({ ...SCOPE, id: own.recordId }));
    assert.equal(await handle.read({ ...SCOPE, id: foreign.recordId }), null);
    const found = handle.internal.control.list(SCOPE);
    assert.equal(found.ok, true);
    assert.deepEqual(found.records.map((record) => record.id), [own.recordId]);
    assert.equal(handle.internal.control.deleteRecord({ ...SCOPE, recordId: foreign.recordId, opKey: 'cross-delete' }).ok, false);
  }
  assert.equal((await b.recall({ ...SCOPE, query: '绿色鹦鹉 alpha' })).hits.length, 0);
  assert.equal((await c.recall({ ...SCOPE, query: '绿色鹦鹉 alpha' })).hits.length, 0);
  assert.equal(provider.__debug().namespaceCount, 3);
  assert.equal(provider.runMaintenance(SCOPE).reason, 'ambiguous-fish-namespace');

  // Export and destructive source removal must not include or affect other namespaces.
  const tx = 'tx-fish-audit-namespace';
  assert.equal(a.transfer.freeze({ ...SCOPE, transactionId: tx }).ok, true);
  const snapshot = a.transfer.exportSnapshot(SCOPE);
  assert.equal(snapshot.entries.length, 1);
  assert.equal(snapshot.entries[0].id, aRec.recordId);
  assert.equal(JSON.stringify(snapshot).includes('蓝色灯塔'), false);
  assert.equal(JSON.stringify(snapshot).includes('紫色珊瑚'), false);
  assert.equal(a.transfer.backup(snapshot, tx, SCOPE).ok, true);
  assert.equal(b.internal.transfer.status(SCOPE).journal, null);
  assert.ok(await b.read({ ...SCOPE, id: bRec.recordId }));
  assert.equal(a.internal.transfer.rollback({ ...SCOPE, transactionId: tx }).ok, true);
  assert.equal(readdirSync(filename + '.namespaces').filter((name) => name.endsWith('.sqlite')).length, 2);
});

test('AUD-01: restart/reversed registration order does not reassign persistent Fish libraries', async (t) => {
  const filename = path.join(temp(t), 'memory.sqlite');
  let provider = createAssociativeMemoryProvider({ databasePath: filename, now: () => NOW });
  const aDesc = descriptor('dsh-fish:a', 'same-owner');
  const bDesc = descriptor('dsh-fish:b', 'same-owner');
  const a = attach(provider, aDesc);
  const b = attach(provider, bDesc);
  const aa = event(a, 'id', '鱼甲 自有记忆');
  const bb = event(b, 'id', '鱼乙 自有记忆');
  await Promise.all([a.internal.index.whenIdle(), b.internal.index.whenIdle()]);
  provider.close();

  provider = createAssociativeMemoryProvider({ databasePath: filename, now: () => NOW });
  t.after(() => provider.close());
  const b2 = attach(provider, bDesc);
  const a2 = attach(provider, aDesc);
  assert.ok(await b2.read({ ...SCOPE, id: bb.recordId }));
  assert.equal(await b2.read({ ...SCOPE, id: aa.recordId }), null);
  assert.ok(await a2.read({ ...SCOPE, id: aa.recordId }));
  assert.equal(await a2.read({ ...SCOPE, id: bb.recordId }), null);
});

test('AUD-01: legacy data needs explicit adoption and database identity cannot silently change', async (t) => {
  const filename = path.join(temp(t), 'memory.sqlite');
  const repo = new Repository(filename, { now: () => NOW });
  const record = newCuriosityRecord({ id: 'legacy-record', now: NOW, gist: '原来的鱼的记忆', herWords: '亲历内容' });
  delete record.evidenceIds;
  repo.insertRecord(record); repo.close();
  assert.throws(() => createAssociativeMemoryProvider({ databasePath: filename }), /Unbound legacy/);
  const aDesc = descriptor('dsh-fish:legacy', 'original-owner');
  const provider = createAssociativeMemoryProvider({ databasePath: filename, now: () => NOW, legacyIdentity: aDesc });
  const b = attach(provider, descriptor('dsh-fish:new', 'other-owner'));
  const a = attach(provider, aDesc);
  assert.equal(await b.read({ ...SCOPE, id: record.id }), null);
  assert.ok(await a.read({ ...SCOPE, id: record.id }));
  provider.close();
  assert.throws(() => createAssociativeMemoryProvider({ databasePath: filename, legacyIdentity: { id: 'dsh-fish:new', ownerId: 'other-owner' } }), /already bound/);
});

test('workspace isolation: outer workspace session and mixed message batch denied; Fish-owned work context allowed', async (t) => {
  const provider = createAssociativeMemoryProvider({ databasePath: ':memory:', now: () => NOW });
  t.after(() => provider.close());
  const desc = descriptor('dsh-fish:work-capable', 'owner-a');
  const h = attach(provider, desc);
  const external = { sessionId: 'workspace-session', context: { channelId: DESK, cwd: '/external/workspace' } };
  assert.equal(h.bindSession(external.sessionId, external.context).ok, false);
  assert.throws(() => h.ingest({ ...external, messages: [{ id: 'outside', role: 'user', text: 'workspace content' }] }), /NOT_OWNER|denied/);
  assert.throws(() => h.ingest({ ...SCOPE, messages: [
    { id: 'good', role: 'user', text: 'Fish message' },
    { id: 'bad', role: 'user', context: { channelId: 'workspace:disk' }, text: 'workspace content' },
  ] }), /message-context-not-fish-desk/);
  assert.throws(() => h.ingest({ ...SCOPE, messages: [
    { id: 'bad-source', role: 'user', source: { kind: 'plugin:workspace' }, text: 'workspace content' },
  ] }), /message-origin-not-fish-human/);
  assert.equal(h.internal.control.list(SCOPE).count, 0, 'mixed batch must not partially enter the library');
  const result = event(h, 'fish-work', 'Fish 自己完成的工作经历', { ...SCOPE.context, mode: 'work', cwd: '/fish/self/work' });
  assert.equal(result.ok, true);
  assert.ok(await h.read({ ...SCOPE, id: result.recordId }));
  // Normalized real fish 1.3.5 input has no source object after its own filter.
  assert.equal(h.ingest({ ...SCOPE, messages: [{ id: 'normalized', role: 'user', content: [{ type: 'text', text: '内部工作对话' }] }] }).ok, true);
  desc.ownerId = 'changed-owner';
  assert.equal(await h.read({ ...SCOPE, id: result.recordId }), null, 'mutable identity cannot reuse old handle');
});

function mockedBridge() {
  let preStep;
  let before = 0;
  let allow = true;
  let resolveProjection = null;
  let startProjection = null;
  const started = new Promise((resolve) => { startProjection = resolve; });
  const provider = { registerConsumer() { return {
    dispose() {}, status: () => ({ connected: true }),
    internal: { projectForStep() { startProjection(); return new Promise((resolve) => { resolveProjection = resolve; }); } },
  }; } };
  const bridge = installHostBridge({ on(_name, callback) { preStep = callback; return () => {}; } },
    provider, { prefetchEnabled: true, audienceVerdict: () => ({ ownerOnly: allow }) });
  const a = descriptor('dsh-fish:a', 'owner-a');
  a.beforeMemoryStep = () => { before++; };
  provider.registerConsumer(a);
  const decision = { kind: 'enter', messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'cue' }] }] };
  return { bridge, provider, decision, started, before: () => before,
    run: (sessionId) => preStep({ sessionId }, () => decision),
    forbid() { allow = false; }, complete() { resolveProjection({ ok: true, turnId: 'turn', text: 'private projection' }); } };
}

test('AUD-04: host rechecks audience after async projection and rejects a new shared audience', async (t) => {
  const x = mockedBridge(); t.after(() => x.bridge.close());
  const running = x.run(SCOPE.sessionId);
  await x.started;
  x.forbid(); x.complete();
  assert.equal(await running, x.decision);
  assert.equal(x.bridge.__debug().stats.injected, 0);
});
test('workspace isolation: ambiguous Fish session or outside workspace does not invoke the Fish hook', async (t) => {
  const x = mockedBridge(); t.after(() => x.bridge.close());
  assert.equal(await x.run('external-workspace'), x.decision);
  assert.equal(x.before(), 0);
  x.provider.registerConsumer(descriptor('dsh-fish:b', 'owner-b'));
  assert.equal(await x.run(SCOPE.sessionId), x.decision);
  assert.equal(x.before(), 0);
});

test('AUD-03: real Fish audience fails closed when its privacy ledger fails, and cannot be borrowed across Fish roots', async (t) => {
  const contractPath = findAssociativeMemoryContractPath();
  assert.ok(contractPath, 'real contract required');
  const realShared = await import(pathToFileURL(path.join(path.dirname(contractPath), 'shared.js')).href);
  const config = { memory: { prefetch: true }, privacy: {} };
  const mk = (readEvents) => createFishHostPolicy({ ctx: {}, root: temp(t), sharedModule: realShared, readConfig: () => config, readEvents });
  const seed = { type: 'seed', id: 'owner-a' };
  const event = { type: 'heard', via: 'qq' };
  const info = { consumer: { id: 'dsh-fish:owner-a', ownerId: 'owner-a' } };
  assert.equal((await mk(() => [seed]).audienceVerdict(SCOPE, info)).ownerOnly, true);
  assert.equal((await mk(() => [seed, event]).audienceVerdict(SCOPE, info)).ownerOnly, false);
  assert.equal((await mk(() => { throw Error('read error'); }).audienceVerdict(SCOPE, info)).ownerOnly, false);
  assert.equal((await mk(() => [seed]).audienceVerdict(SCOPE, { consumer: { id: 'dsh-fish:owner-b', ownerId: 'owner-b' } })).ownerOnly, false);
  const root = temp(t);
  writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
  writeFileSync(path.join(root, 'events' + '.jsonl'), JSON.stringify(seed) + '\n{partial');
  assert.equal((await createFishHostPolicy({ root, ctx: {}, sharedModule: realShared }).audienceVerdict(SCOPE, info)).ownerOnly, false);
});
