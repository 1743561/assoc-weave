/**
 * FM-04 follow-up — the real fish host policy adapter.
 *
 * It reads fish's own config + event ledger files (read-only) and calls the
 * installed fish shared.js `audienceVerdict` directly. These tests use a
 * temp fish root with synthetic config/events only; they never read real
 * fish data.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createFishHostPolicy } from '../src/plugin/fish-host-policy.mjs';
import { findAssociativeMemoryContractPath } from '../src/contract/fish-contract-loader.mjs';

const contractPath = findAssociativeMemoryContractPath();
const fishTest = contractPath
  ? test
  : (name, fn) => test(name, { skip: 'installed fish shared.js missing' }, fn);

function makeRoot(t, config, options = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fm-04-fish-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (config !== null) writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  if (options.events !== undefined) {
    writeFileSync(
      path.join(dir, 'events' + '.jsonl'),
      options.events.map((event) => JSON.stringify(event)).join('\n'),
    );
  }
  if (options.channels !== undefined) {
    writeFileSync(path.join(dir, 'channels.json'), JSON.stringify(options.channels));
  }
  return dir;
}

const PAYLOAD = { agent: { session: { header: { id: 'fish-desk' } } } };

fishTest('FM-04 fish host policy: pure owner config → prefetch on + ownerOnly true; prefetch=false is honoured', async (t) => {
  const dir = makeRoot(t, {
    memory: { prefetch: true },
    privacy: { sharedSession: false, hideOnlyInGroup: false },
  }, { events: [] });
  const policy = createFishHostPolicy({ root: dir, ctx: {} });
  assert.equal(policy.prefetchEnabled(), true);
  const verdict = await policy.audienceVerdict(PAYLOAD, { sessionId: 'fish-desk', tool: 'her_recall' });
  assert.deepEqual(verdict, { ownerOnly: true, room: '' });

  const offDir = makeRoot(t, {
    memory: { prefetch: false },
    privacy: { sharedSession: false },
  }, { events: [] });
  assert.equal(createFishHostPolicy({ root: offDir, ctx: {} }).prefetchEnabled(), false);
});

fishTest('FM-04 fish host policy: shared session (explicit or bridge-configured auto) → ownerOnly false', async (t) => {
  const sharedDir = makeRoot(t, {
    memory: { prefetch: true },
    privacy: { sharedSession: true, hideOnlyInGroup: false },
  }, { events: [] });
  const shared = await createFishHostPolicy({ root: sharedDir, ctx: {} })
    .audienceVerdict(PAYLOAD, { sessionId: 'fish-desk', tool: 'her_recall' });
  assert.equal(shared.ownerOnly, false);

  // sharedSession unset = auto: bridgeConfigured(config) makes fish treat the
  // session as shared (this is the real profile's shape).
  const bridgeDir = makeRoot(t, {
    memory: { prefetch: true },
    privacy: { hideOnlyInGroup: false },
    bridge: { port: 12345, ownerIds: ['owner-1'] },
  }, { events: [] });
  const bridged = await createFishHostPolicy({ root: bridgeDir, ctx: {} })
    .audienceVerdict(PAYLOAD, { sessionId: 'fish-desk', tool: 'her_recall' });
  assert.equal(bridged.ownerOnly, false);
});

fishTest('FM-04 fish host policy: hideOnlyInGroup asks ctx.bail; no answer/invalid answer fails closed, valid answer passes', async (t) => {
  const dir = makeRoot(t, {
    memory: { prefetch: true },
    privacy: { sharedSession: true, hideOnlyInGroup: true },
  }, {
    events: [],
    channels: { list: [{ sessionId: 'fish-desk', scene: 'group' }] },
  });

  const noAnswer = await createFishHostPolicy({ root: dir, ctx: {} })
    .audienceVerdict(PAYLOAD, { sessionId: 'fish-desk', tool: 'her_recall' });
  assert.equal(noAnswer.ownerOnly, false);

  const throwing = await createFishHostPolicy({
    root: dir,
    ctx: { bail: () => { throw new Error('audience listener failed'); } },
  }).audienceVerdict(PAYLOAD, { sessionId: 'fish-desk', tool: 'her_recall' });
  assert.equal(throwing.ownerOnly, false);

  const valid = await createFishHostPolicy({
    root: dir,
    ctx: { bail: (name, payload) => {
      assert.equal(name, 'dsh-fish/audience');
      assert.equal(payload.tool, 'her_recall');
      return { ownerOnly: true, room: 'group:g1' };
    } },
  }).audienceVerdict(PAYLOAD, { sessionId: 'fish-desk', tool: 'her_recall' });
  assert.equal(valid.ownerOnly, true);
  // fish's askAudience intentionally returns room:'' whenever ownerOnly is
  // true (owner-only is the wider permission).
  assert.equal(valid.room, '');
});

fishTest('FM-04 fish host policy: missing config or shared.js means fail closed (prefetch false, ownerOnly false)', async (t) => {
  const emptyDir = makeRoot(t, null, { events: [] });
  const missingConfig = createFishHostPolicy({ root: emptyDir, ctx: {} });
  assert.equal(missingConfig.prefetchEnabled(), false);
  assert.equal(
    (await missingConfig.audienceVerdict(PAYLOAD, { sessionId: 'fish-desk', tool: 'her_recall' })).ownerOnly,
    false,
  );

  const dir = makeRoot(t, { memory: { prefetch: true }, privacy: { sharedSession: false } }, { events: [] });
  const noSharedModule = createFishHostPolicy({
    root: dir,
    ctx: {},
    sharedModule: {}, // no audienceVerdict function
    readConfig: () => ({ memory: { prefetch: true } }),
  });
  assert.equal(
    (await noSharedModule.audienceVerdict(PAYLOAD, { sessionId: 'fish-desk', tool: 'her_recall' })).ownerOnly,
    false,
  );
});
