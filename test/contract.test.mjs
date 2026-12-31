import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import {
  CAPABILITIES_SNAPSHOT,
  CHANNEL_ID_EXAMPLES,
  DESCRIPTOR_FUNCTIONS,
  DESCRIPTOR_KEYS,
  HANDLE_METHODS,
  MEMORY_DIRECTORY_SNAPSHOT,
  MEMORY_PROTOCOL_SNAPSHOT,
  MEMORY_VERSION_SNAPSHOT,
  TRANSFER_METHODS,
} from '../src/contract/contract-shape.mjs';
import { createFakeAssociativeMemoryService } from '../src/contract/fake-associative-memory-service.mjs';
import {
  fishMemoryContractCandidates,
  loadAssociativeMemoryContract,
} from '../src/contract/fish-contract-loader.mjs';
import {
  createProviderStub,
  isOwnerDeskChannel,
  STUB_MANIFEST,
} from '../src/contract/provider-stub.mjs';

const vector = JSON.parse(
  readFileSync(new URL('../fixtures/contract-vector.json', import.meta.url), 'utf8'),
);

// Hard M0 contract gate: missing the real module is a failure by default.
// Only an explicit opt-in may use the degraded skip route.
const loaded = await loadAssociativeMemoryContract();
const allowMissingContract = process.env.M0_ALLOW_MISSING_CONTRACT === '1';
const missingContractMessage = loaded
  ? undefined
  : [
      'M0 contract gate: real fish memory contract module is missing.',
      'Expected file: node_modules/@ssamurias/dsh-fish/lib/memory-contract.js (under DSH_PROFILE_DIR, or a profile under homedir).',
      `Checked candidates: ${fishMemoryContractCandidates().join(' | ')}`,
      'Fix the fish installation/path, or set M0_ALLOW_MISSING_CONTRACT=1 only to explicitly allow the degraded skip route.',
    ].join(' ');
const contractTest = (name, fn) => {
  if (loaded) return test(name, fn);
  if (allowMissingContract) {
    return test(
      name,
      { skip: `${missingContractMessage} [skipped because M0_ALLOW_MISSING_CONTRACT=1]` },
      fn,
    );
  }
  return test(name, () => {
    assert.fail(missingContractMessage);
  });
};

const OWNER_DESK = 'owner:desk';
const SESSIONS = [
  { id: 'desk-1', channelId: OWNER_DESK },
  { id: 'group-1', channelId: 'group:g1' },
  { id: 'private-1', channelId: 'private:p1' },
  { id: 'session-1', channelId: 'session:s1' },
];

// Minimal projection shape recorded from fish 1.3.5. It is only kept and
// inspected as data; the stub does not build or interpret projections.
const SAMPLE_PROJECTION = {
  projectionVersion: 1,
  sessionId: 'desk-1',
  turnId: 'turn-1',
  generatedAt: '2026-12-27T00:00:00.000Z',
  sections: [{ name: 'fish:wake-now', order: 0, text: '这一阵你总回到「潮汐」。' }],
  context: [{ name: 'fish:cue', order: 0, text: '上一轮留下的线索' }],
};

async function createProbe(options = {}) {
  const service = await createFakeAssociativeMemoryService({
    loaded,
    ownerId: options.ownerId ?? 'm0-owner',
    sessions: options.sessions ?? SESSIONS,
    paused: options.paused ?? false,
  });
  assert.ok(service, 'createFakeAssociativeMemoryService needs the loaded real contract');
  const stub =
    options.stub ??
    createProviderStub({
      recallHits: options.recallHits ?? [{ id: 'hit-1', text: 'owner desk only' }],
    });
  const unregister = service.registerProvider(stub);
  const handle = options.connect === false ? null : service.connect('associative-memory-m0');
  return {
    service,
    stub,
    handle,
    unregister,
    descriptor: service.descriptorFor('associative-memory-m0'),
  };
}

function confirmEnable(service, descriptor) {
  const request = descriptor.requestConnection({ enabled: true });
  assert.equal(request.ok, true);
  assert.equal(request.pending, true);
  assert.equal(typeof request.requestId, 'string');
  assert.equal(descriptor.isEnabled(), false);
  const confirmed = service.confirmConnectionByOwner(request.requestId);
  assert.equal(confirmed.ok, true);
  assert.equal(descriptor.isEnabled(), true);
  return request;
}

function ownerRecall(handle, extra = {}) {
  return handle.recall({
    sessionId: 'desk-1',
    context: { channelId: OWNER_DESK },
    query: '潮汐',
    topK: 5,
    ...extra,
  });
}

// ---------------------------------------------------------------------------
// Snapshots and the real contract module
// ---------------------------------------------------------------------------

test('contract snapshot: fixture shape constants agree with the checked 1.3.5 surface', () => {
  assert.deepEqual([...HANDLE_METHODS], vector.handleMethods);
  assert.equal(HANDLE_METHODS.length, 11);
  assert.equal(new Set(HANDLE_METHODS).size, 11);
  assert.deepEqual([...TRANSFER_METHODS], vector.transferMethods);
  assert.equal(TRANSFER_METHODS.length, 6);
  assert.equal(new Set(TRANSFER_METHODS).size, 6);
  assert.deepEqual([...CHANNEL_ID_EXAMPLES], vector.channelIdExamples);
  assert.equal(CHANNEL_ID_EXAMPLES[0], OWNER_DESK);
  assert.deepEqual([...CAPABILITIES_SNAPSHOT], vector.capabilities);
  assert.equal(CAPABILITIES_SNAPSHOT.length, 12);
  assert.equal(new Set(CAPABILITIES_SNAPSHOT).size, 12);
  assert.equal(MEMORY_PROTOCOL_SNAPSHOT, vector.protocol);
  assert.equal(MEMORY_VERSION_SNAPSHOT, vector.version);
  assert.equal(MEMORY_DIRECTORY_SNAPSHOT, vector.directory);
  assert.equal(DESCRIPTOR_KEYS.length, 19);
  assert.equal(new Set(DESCRIPTOR_KEYS).size, 19);
  assert.equal(DESCRIPTOR_FUNCTIONS.length, 12);
  for (const name of DESCRIPTOR_FUNCTIONS) assert.ok(DESCRIPTOR_KEYS.includes(name));
});

test('channel gate: isOwnerDeskChannel is true only for the literal owner:desk', () => {
  assert.equal(isOwnerDeskChannel(OWNER_DESK), true);
  for (const channelId of vector.channelIdExamples.filter((id) => id !== OWNER_DESK)) {
    assert.equal(isOwnerDeskChannel(channelId), false, channelId);
  }
  for (const channelId of ['owner:other', 'OWNER:DESK', 'desk', '', null, undefined]) {
    assert.equal(isOwnerDeskChannel(channelId), false, String(channelId));
  }
});

contractTest('contract snapshot: real exports match protocol, version, directory and all 12 capabilities', () => {
  const m = loaded.module;
  assert.equal(m.MEMORY_PROTOCOL, vector.protocol);
  assert.equal(m.MEMORY_PROTOCOL, MEMORY_PROTOCOL_SNAPSHOT);
  assert.equal(m.MEMORY_VERSION, vector.version);
  assert.equal(m.MEMORY_VERSION, MEMORY_VERSION_SNAPSHOT);
  assert.equal(m.MEMORY_DIRECTORY, vector.directory);
  assert.equal(m.MEMORY_DIRECTORY, MEMORY_DIRECTORY_SNAPSHOT);
  assert.equal(m.DAILY_VIEW_VERSION, vector.dailyViewVersion);
  assert.equal(typeof m.dailyEventView, 'function');
  assert.equal(Array.isArray(m.MEMORY_CAPABILITIES), true);
  assert.equal(m.MEMORY_CAPABILITIES.length, 12);
  assert.equal(new Set(m.MEMORY_CAPABILITIES).size, 12);
  assert.deepEqual([...m.MEMORY_CAPABILITIES], vector.capabilities);
  assert.deepEqual([...STUB_MANIFEST.capabilities], vector.capabilities);
  assert.deepEqual(Object.keys(m).sort(), [...vector.contractExports].sort());
  assert.equal('registerProvider' in m, false);
  assert.equal('registerMemoryProvider' in m, false);
});

contractTest('contract: providerId prefers backend and falls back to provider', () => {
  const { providerId } = loaded.module;
  assert.equal(providerId({ backend: 'memu', provider: 'fallback' }), 'memu');
  assert.equal(providerId({ provider: 'fallback' }), 'fallback');
  assert.equal(providerId({ backend: 'associative-memory-m0' }), 'associative-memory-m0');
  assert.equal(providerId({}), undefined);
  assert.equal(providerId(null), undefined);
  assert.equal(providerId({ backend: '', provider: 'fallback' }), 'fallback');
});

contractTest('contract: compatibleProvider accepts the stub and rejects broken manifests', () => {
  const { compatibleProvider } = loaded.module;
  const stub = createProviderStub();
  assert.equal(compatibleProvider(stub), true);

  for (const missing of stub.manifest.capabilities) {
    const broken = {
      ...stub,
      manifest: {
        ...stub.manifest,
        capabilities: stub.manifest.capabilities.filter((name) => name !== missing),
      },
    };
    assert.equal(compatibleProvider(broken), false, `must reject when ${missing} is missing`);
  }

  assert.equal(
    compatibleProvider({ ...stub, manifest: { ...stub.manifest, protocol: 'other.protocol' } }),
    false,
  );
  assert.equal(compatibleProvider({ ...stub, manifest: { ...stub.manifest, version: 2 } }), false);
  assert.equal(
    compatibleProvider({ ...stub, manifest: { ...stub.manifest, version: '1' } }),
    false,
  );
  assert.equal(compatibleProvider(null), false);
  assert.equal(compatibleProvider({ manifest: stub.manifest, registerConsumer: null }), false);
  assert.equal(compatibleProvider({ registerConsumer: stub.registerConsumer }), false);

  for (const badId of ['native', 'FISH', 'bad id', 'a'.repeat(81), '', '-leading-dash']) {
    const broken = {
      ...stub,
      manifest: { ...stub.manifest, backend: badId, provider: badId },
    };
    assert.equal(compatibleProvider(broken), false, `must reject provider id ${badId}`);
  }
  assert.equal(
    compatibleProvider({
      ...stub,
      manifest: { ...stub.manifest, backend: undefined, provider: 'native' },
    }),
    false,
  );

  assert.equal(
    compatibleProvider({
      ...stub,
      manifest: { ...stub.manifest, capabilities: [...stub.manifest.capabilities, 'future'] },
    }),
    true,
    'extra capabilities are compatible',
  );
  assert.equal(
    compatibleProvider({
      ...stub,
      manifest: { ...stub.manifest, backend: undefined, provider: 'm0-fallback' },
    }),
    true,
    'provider is used when backend is absent',
  );
  assert.equal(
    compatibleProvider({ ...stub, manifest: { ...stub.manifest, backend: 'a'.repeat(80) } }),
    true,
    'an 80-character provider id is within the checked regexp',
  );
});

// ---------------------------------------------------------------------------
// Fake service: registry, descriptor and connect lifecycle
// ---------------------------------------------------------------------------

contractTest('fake service: register/list, incompatible ignored, duplicate id refused, unregister safe without connect', async () => {
  const service = await createFakeAssociativeMemoryService({ loaded, sessions: SESSIONS });
  const stub = createProviderStub();
  const unregister = service.registerProvider(stub);

  assert.deepEqual(service.list().map((row) => row.id), ['associative-memory-m0']);
  assert.equal(service.list()[0].connected, false);
  assert.equal(service.list()[0].label, stub.manifest.label);

  const incompatible = createProviderStub({
    manifest: {
      ...STUB_MANIFEST,
      capabilities: STUB_MANIFEST.capabilities.slice(1),
    },
  });
  const offIncompatible = service.registerProvider(incompatible);
  assert.equal(typeof offIncompatible, 'function');
  assert.equal(service.list().length, 1);
  offIncompatible();

  const duplicate = createProviderStub();
  assert.throws(
    () => service.registerProvider(duplicate),
    (error) => error?.code === 'DUPLICATE_PROVIDER_ID',
  );
  assert.equal(service.list().length, 1);
  assert.equal(service.__debug().duplicateAttempts, 1);
  assert.equal(service.__debug().incompatibleAttempts, 1);

  unregister();
  unregister();
  assert.deepEqual(service.list(), []);
  assert.equal(stub.__debug().disposed, false, 'no handle was created, so there was nothing to dispose');
  assert.throws(() => service.connect('associative-memory-m0'), /not registered/);
});

contractTest('fake service: descriptor exposes the known keys/functions and mirrors the injected ledger', async () => {
  const { service } = await createProbe({ connect: false });
  assert.equal(service.descriptorFor('associative-memory-m0'), null);
  assert.deepEqual(service.manifest, {
    protocol: loaded.module.MEMORY_PROTOCOL,
    version: loaded.module.MEMORY_VERSION,
    consumer: 'dsh-fish',
  });

  service.connect('associative-memory-m0');
  const descriptor = service.descriptorFor('associative-memory-m0');
  for (const key of DESCRIPTOR_KEYS) {
    assert.ok(Object.hasOwn(descriptor, key), `descriptor.${key} must exist`);
  }
  for (const name of DESCRIPTOR_FUNCTIONS) {
    assert.equal(typeof descriptor[name], 'function', `descriptor.${name}`);
  }
  assert.equal(descriptor.protocol, loaded.module.MEMORY_PROTOCOL);
  assert.equal(descriptor.versionRange, 1);
  assert.equal(descriptor.id, 'dsh-fish:m0-owner');
  assert.equal(descriptor.ownerId, 'm0-owner');
  assert.equal(descriptor.label, 'dsh-fish');
  assert.equal(descriptor.version, '1.3.5');
  assert.deepEqual([...descriptor.requires], [...loaded.module.MEMORY_CAPABILITIES]);

  assert.equal(descriptor.isEnabled(), false);
  assert.equal(descriptor.isPaused(), false);
  assert.deepEqual(
    descriptor.sessions().map((row) => [row.id, row.channelId, row.context.channelId]),
    SESSIONS.map((row) => [row.id, row.channelId, row.channelId]),
  );
  assert.equal(descriptor.ownsSession('desk-1'), true);
  assert.equal(descriptor.ownsSession('group-1'), true);
  assert.equal(descriptor.ownsSession('not-a-session'), false);
  assert.deepEqual(descriptor.sessionContext('desk-1'), { channelId: OWNER_DESK });
  assert.deepEqual(
    descriptor.contextForStep({ agent: { session: { id: 'group-1' } } }),
    { channelId: 'group:g1' },
  );
  assert.equal(descriptor.sanitizeMemory('原文'), '原文');
  assert.equal(descriptor.acceptHuman({ role: 'user' }, 'desk-1'), true);
  assert.equal(descriptor.acceptHuman({ role: 'assistant' }, 'desk-1'), false);

  service.setPaused(true);
  assert.equal(descriptor.isPaused(), true);
  assert.deepEqual(descriptor.sessions(), []);
  assert.equal(descriptor.ownsSession('desk-1'), true);
  service.setPaused(false);
  assert.equal(descriptor.sessions().length, SESSIONS.length);
});

contractTest('fake service: connect returns a complete handle; status is sync; unregister disposes once', async () => {
  const { service, stub, handle, unregister } = await createProbe();
  assert.equal(typeof handle, 'object');
  const functionKeys = Object.keys(handle)
    .filter((key) => typeof handle[key] === 'function')
    .sort();
  assert.deepEqual(functionKeys, [...vector.handleMethods].sort());
  assert.deepEqual(Object.keys(handle.transfer).sort(), [...vector.transferMethods].sort());
  for (const name of vector.handleMethods) assert.equal(typeof handle[name], 'function');
  for (const name of vector.transferMethods) {
    assert.equal(typeof handle.transfer[name], 'function');
  }
  assert.equal(handle.manifest, undefined, 'fish 1.3.5 does not check handle.manifest');

  const status = handle.status();
  assert.equal(typeof status, 'object');
  assert.equal(typeof status.then, 'undefined');
  assert.equal(status.connected, false);
  assert.deepEqual(Object.keys(status), ['connected']);
  assert.equal(service.list()[0].connected, false);

  confirmEnable(service, service.descriptorFor('associative-memory-m0'));
  assert.equal(handle.status().connected, true);
  assert.equal(service.list()[0].connected, true);

  unregister();
  assert.equal(stub.__debug().disposed, true);
  assert.equal(stub.__debug().disposeCount, 1);
  assert.equal(handle.status().connected, false);
  assert.deepEqual(service.list(), []);
  unregister();
  assert.equal(stub.__debug().disposeCount, 1, 'unregister is idempotent');
});

contractTest('stub registerConsumer: checks the descriptor minimally', async () => {
  const { descriptor } = await createProbe();
  const stub = createProviderStub();
  assert.throws(() => stub.registerConsumer(null), /descriptor must be an object/);
  assert.throws(() => stub.registerConsumer({}), /missing required fields/);

  const missingFunction = { ...descriptor };
  delete missingFunction.acceptHuman;
  assert.throws(() => stub.registerConsumer(missingFunction), /acceptHuman/);
  assert.throws(
    () => stub.registerConsumer({ ...descriptor, protocol: 'wrong' }),
    /protocol/,
  );
  assert.throws(
    () => stub.registerConsumer({ ...descriptor, versionRange: 2 }),
    /versionRange/,
  );
  assert.throws(() => stub.registerConsumer({ ...descriptor, id: 'not-fish' }), /id/);
  assert.throws(() => stub.registerConsumer({ ...descriptor, ownerId: '' }), /ownerId/);
  assert.throws(() => stub.registerConsumer({ ...descriptor, requires: null }), /requires/);
});

// ---------------------------------------------------------------------------
// Owner confirmation is not provider-controlled
// ---------------------------------------------------------------------------

contractTest('connection: requestConnection only queues; setEnabled cannot self-confirm; owner confirm enables', async () => {
  const { service, descriptor, stub, handle } = await createProbe();
  assert.equal(descriptor.isEnabled(), false);
  assert.equal(handle.status().connected, false);
  assert.equal(typeof stub.confirmConnectionByOwner, 'undefined');
  assert.equal(typeof descriptor.confirmConnectionByOwner, 'undefined');
  assert.equal(typeof descriptor.confirm, 'undefined');

  const request = descriptor.requestConnection({ enabled: true });
  assert.equal(request.ok, true);
  assert.equal(request.pending, true);
  assert.equal(typeof request.requestId, 'string');
  assert.equal(descriptor.isEnabled(), false, 'requestConnection must not enable');
  assert.equal(handle.status().connected, false);

  await assert.rejects(() => descriptor.setEnabled(true));
  assert.equal(descriptor.isEnabled(), false, 'setEnabled cannot enable without the owner');

  const again = descriptor.requestConnection({ enabled: true });
  assert.equal(again.ok, true);
  assert.equal(again.pending, true);
  assert.equal(again.requestId, request.requestId, 'the same pending request is deduplicated');
  assert.equal(service.pendingRequests().length, 1);

  const unknown = service.confirmConnectionByOwner('no-such-request');
  assert.equal(unknown.ok, false);
  assert.equal(descriptor.isEnabled(), false);

  const confirmed = service.confirmConnectionByOwner(request.requestId);
  assert.equal(confirmed.ok, true);
  assert.equal(descriptor.isEnabled(), true);
  assert.equal(handle.status().connected, true);
  assert.equal(service.pendingRequests().length, 0);

  await descriptor.setEnabled(true);
  assert.equal(descriptor.isEnabled(), true);
  await assert.rejects(() => descriptor.setEnabled(false));
  assert.equal(descriptor.isEnabled(), true, 'setEnabled cannot revoke either');
});

// ---------------------------------------------------------------------------
// bindSession, channel gate, projection and fail-closed operations
// ---------------------------------------------------------------------------

contractTest('bindSession: only owner:desk is eligible; group/private/session stay fail-closed', async () => {
  const { service, descriptor, handle, stub } = await createProbe();
  confirmEnable(service, descriptor);

  const owner = handle.bindSession('desk-1', {
    channelId: OWNER_DESK,
    projection: SAMPLE_PROJECTION,
  });
  assert.equal(owner.ok, true);
  assert.equal(owner.bound, true);
  assert.equal(stub.__debug().bound.length, 1);
  assert.equal(stub.__debug().bound[0].hasProjection, true);
  assert.equal(stub.__debug().bound[0].projection.projectionVersion, 1);

  const allowed = ownerRecall(handle);
  assert.deepEqual(allowed.hits.map((hit) => hit.id), ['hit-1']);
  assert.deepEqual(allowed.files, []);
  assert.deepEqual(allowed.errors, []);
  assert.equal(allowed.ok, true);

  for (const row of SESSIONS.filter((entry) => entry.channelId !== OWNER_DESK)) {
    const bound = handle.bindSession(row.id, {
      channelId: row.channelId,
      projection: SAMPLE_PROJECTION,
    });
    assert.equal(bound.ok, false, `${row.channelId} must not bind`);
    assert.equal(bound.code, 'NOT_OWNER');

    const deniedRecall = handle.recall({
      sessionId: row.id,
      context: { channelId: row.channelId },
      query: 'x',
      topK: 5,
    });
    assert.deepEqual(deniedRecall.hits, [], `${row.channelId} recall must not return data`);
    assert.deepEqual(deniedRecall.files, []);
    assert.equal(deniedRecall.ok, false);
    assert.deepEqual(deniedRecall.errors, ['NOT_OWNER']);

    assert.equal(
      handle.read({ sessionId: row.id, context: { channelId: row.channelId }, id: 'hit-1' }),
      null,
    );
    for (const method of ['write', 'update', 'project', 'ingest', 'consolidate']) {
      const result = handle[method]({
        sessionId: row.id,
        context: { channelId: row.channelId },
      });
      assert.equal(result.ok, false, `${method} must reject ${row.channelId}`);
      assert.equal(result.code, 'NOT_OWNER');
    }
  }

  let debug = stub.__debug();
  assert.deepEqual(debug.bound.map((row) => row.sessionId), ['desk-1']);
  assert.deepEqual(
    debug.blocked.map((row) => row.sessionId).sort(),
    ['group-1', 'private-1', 'session-1'],
  );

  // A caller cannot spoof the ledger by labelling a group session owner:desk.
  const spoof = handle.bindSession('group-1', { channelId: OWNER_DESK });
  assert.equal(spoof.ok, false);
  const spoofRecall = handle.recall({
    sessionId: 'group-1',
    context: { channelId: OWNER_DESK },
    query: 'x',
    topK: 5,
  });
  assert.deepEqual(spoofRecall.hits, []);
  debug = stub.__debug();
  assert.deepEqual(debug.bound.map((row) => row.sessionId), ['desk-1']);
  assert.equal(
    debug.blocked.find((row) => row.sessionId === 'group-1').reason,
    'ledger-channel-not-owner-desk',
  );

  // Pause/disable-style runtime gates fail closed too.
  service.setPaused(true);
  assert.deepEqual(ownerRecall(handle).hits, []);
  service.setPaused(false);
  assert.equal(ownerRecall(handle).hits.length, 1);
});

contractTest('bindSession: channel-only context without projection is accepted and projection stays optional', async () => {
  const { service, descriptor, handle, stub } = await createProbe();

  const beforeOwner = handle.bindSession('desk-1', { channelId: OWNER_DESK });
  assert.equal(beforeOwner.ok, true);
  assert.equal(stub.__debug().bound.length, 1);
  assert.equal(stub.__debug().bound[0].hasProjection, false);
  assert.equal(stub.__debug().bound[0].projection, null);
  assert.deepEqual(ownerRecall(handle).hits, [], 'binding alone does not enable reads');

  confirmEnable(service, descriptor);
  assert.deepEqual(ownerRecall(handle).hits.map((hit) => hit.id), ['hit-1']);

  const rebound = handle.bindSession('desk-1', {
    channelId: OWNER_DESK,
    speakerId: 'speaker-7',
  });
  assert.equal(rebound.ok, true);
  assert.equal(stub.__debug().bound[0].hasProjection, false);
  assert.equal(stub.__debug().bound[0].projection, null);
  assert.equal(stub.__debug().bound[0].speakerId, 'speaker-7');

  const withProjection = handle.bindSession('desk-1', {
    channelId: OWNER_DESK,
    speakerId: 'speaker-7',
    projection: SAMPLE_PROJECTION,
  });
  assert.equal(withProjection.ok, true);
  assert.equal(stub.__debug().bound[0].hasProjection, true);
  assert.equal(stub.__debug().bound[0].projection.projectionVersion, 1);
  assert.equal(stub.__debug().bound[0].projection.turnId, 'turn-1');
});

contractTest('stub lifecycle: releaseSession revokes reads; dispose clears bindings and fails closed', async () => {
  const { service, descriptor, handle, stub } = await createProbe();
  confirmEnable(service, descriptor);

  assert.equal(handle.bindSession('desk-1', { channelId: OWNER_DESK }).ok, true);
  assert.equal(ownerRecall(handle).hits.length, 1);

  assert.equal(handle.releaseSession('desk-1').released, true);
  assert.deepEqual(ownerRecall(handle).hits, []);
  assert.equal(handle.bindSession('desk-1', { channelId: OWNER_DESK }).ok, true);
  assert.equal(ownerRecall(handle).hits.length, 1);

  handle.dispose();
  assert.equal(stub.__debug().disposed, true);
  assert.equal(stub.__debug().disposeCount, 1);
  assert.deepEqual(stub.__debug().bound, []);
  assert.equal(handle.status().connected, false);
  assert.deepEqual(ownerRecall(handle).hits, []);
  assert.equal(handle.bindSession('desk-1', { channelId: OWNER_DESK }).ok, false);
  for (const method of ['write', 'update', 'project', 'ingest', 'consolidate']) {
    assert.equal(handle[method]({ sessionId: 'desk-1' }).ok, false, `${method} after dispose`);
  }
  handle.dispose();
  assert.equal(stub.__debug().disposeCount, 1, 'dispose is idempotent');
});

contractTest('stub transfer: all six methods are callable minimal stubs', async () => {
  const { handle } = await createProbe();
  const transfer = handle.transfer;
  assert.deepEqual(await transfer.freeze(), { ok: true, stub: true });
  const snapshot = await transfer.exportSnapshot();
  assert.equal(snapshot.schema, 'dsh.memory-snapshot');
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.ownerId, 'm0-owner');
  assert.deepEqual(snapshot.entries, []);
  assert.equal((await transfer.backup(snapshot, 'tx-1')).stub, true);
  assert.equal((await transfer.stage(snapshot, 'tx-1')).stub, true);
  assert.equal((await transfer.removeSource(snapshot, 'tx-1')).stub, true);
  assert.equal((await transfer.activate('tx-1')).stub, true);
});

// ---------------------------------------------------------------------------
// Isolation evidence: read-only, no real service/provider wiring, no writes
// ---------------------------------------------------------------------------

test('isolation: probe sources have no write/network API and use only the read-only loader', async () => {
  const sourcePaths = [
    ['contract-shape.mjs', '../src/contract/contract-shape.mjs'],
    ['fish-contract-loader.mjs', '../src/contract/fish-contract-loader.mjs'],
    ['fake-associative-memory-service.mjs', '../src/contract/fake-associative-memory-service.mjs'],
    ['provider-stub.mjs', '../src/contract/provider-stub.mjs'],
    ['probe-contract.mjs', '../scripts/probe-contract.mjs'],
  ];
  const sources = sourcePaths.map(([name, relative]) => ({
    name,
    text: readFileSync(new URL(relative, import.meta.url), 'utf8'),
  }));
  const byName = new Map(sources.map((source) => [source.name, source.text]));
  const writeApi =
    /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|mkdir|mkdirSync|mkdtemp|rm|rmSync|unlink|unlinkSync|rename|renameSync|copyFile|copyFileSync|truncate)\s*\(/;

  for (const { name, text } of sources) {
    assert.equal(writeApi.test(text), false, `${name} must not contain a filesystem write API`);
    assert.equal(/\bfetch\s*\(/.test(text), false, `${name} must not use network fetch`);
    assert.equal(/new\s+WebSocket|XMLHttpRequest/.test(text), false, `${name} must not use the network`);
    assert.equal(
      /\bDate\.now\s*\(|new\s+Date\s*\(\s*\)/.test(text),
      false,
      `${name} must not read the ambient clock`,
    );
  }

  const loader = byName.get('fish-contract-loader.mjs');
  assert.match(loader, /pathToFileURL/);
  assert.match(loader, /await import\(/);
  assert.equal(loader.includes('memory-provider.js'), false);
  assert.equal(loader.includes('registerMemoryProvider'), false);
  assert.deepEqual(
    [...loader.matchAll(/from\s+['"](node:[^'"]+)['"]/g)].map((match) => match[1]).sort(),
    ['node:fs', 'node:os', 'node:path', 'node:url'],
  );
  assert.match(loader, /import\s*\{\s*existsSync\s*\}\s*from\s*'node:fs'/);

  for (const name of ['contract-shape.mjs', 'provider-stub.mjs', 'fake-associative-memory-service.mjs']) {
    const text = byName.get(name);
    assert.equal(/from\s+['"]node:/.test(text), false, `${name} must stay in-memory`);
    assert.equal(/\bprocess\.env\b/.test(text), false, `${name} must not read the ambient env`);
    assert.equal(/\bhomedir\s*\(/.test(text), false, `${name} must not look up the home directory`);
  }

  assert.equal(typeof globalThis.fishMemory, 'undefined');
  const envBefore = process.env.DSH_PROFILE_DIR;
  const contractStatBefore = loaded
    ? { mtimeMs: statSync(loaded.path).mtimeMs, size: statSync(loaded.path).size }
    : null;

  if (loaded) {
    const service = await createFakeAssociativeMemoryService({ loaded, sessions: SESSIONS });
    assert.equal(service.__debug().fake, true);
    assert.equal(service.__debug().contractPath, loaded.path);
    assert.equal(
      loaded.path.split(path.sep).join('/').endsWith('/node_modules/@ssamurias/dsh-fish/lib/memory-contract.js'),
      true,
    );
    assert.equal('registerProvider' in loaded.module, false);
    assert.equal('registerMemoryProvider' in loaded.module, false);

    const stub = createProviderStub();
    const unregister = service.registerProvider(stub);
    const handle = service.connect('associative-memory-m0');
    const descriptor = service.descriptorFor('associative-memory-m0');
    descriptor.requestConnection({ enabled: true });
    handle.bindSession('desk-1', { channelId: OWNER_DESK, projection: SAMPLE_PROJECTION });
    ownerRecall(handle);
    assert.equal(service.__debug().providerIds.length, 1);
    unregister();
    assert.equal(service.__debug().providerIds.length, 0);
    assert.equal(stub.__debug().disposed, true);
    assert.equal(handle.status().connected, false);
    const contractStatAfter = statSync(loaded.path);
    assert.equal(contractStatAfter.mtimeMs, contractStatBefore.mtimeMs);
    assert.equal(contractStatAfter.size, contractStatBefore.size);
  }

  assert.equal(process.env.DSH_PROFILE_DIR, envBefore, 'the probe must not mutate the environment');
});
