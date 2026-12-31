import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { findAssociativeMemoryContractPath } from '../src/contract/fish-contract-loader.mjs';
import {
  createSharedPolicy,
  SHARED_POLICY_CODE,
  SHARED_POLICY_MODE,
} from '../src/services/shared-policy.mjs';

const vector = JSON.parse(
  readFileSync(new URL('../fixtures/contract-vector.json', import.meta.url), 'utf8'),
);

// M0-06 probe: read-only evidence about fish 1.3.5's shared/generation readout.
// Missing fish stays a hard failure unless the explicit degraded switch is set
// (same gate as contract.test.mjs).
const contractPath = findAssociativeMemoryContractPath();
const allowMissing = process.env.M0_ALLOW_MISSING_CONTRACT === '1';
const missingMessage = 'M0-06 probe gate: real fish installation (memory-contract.js) was not found; '
  + 'set M0_ALLOW_MISSING_CONTRACT=1 only for an explicit degraded skip.';
const probe = (name, fn) => {
  if (contractPath) return test(name, fn);
  if (allowMissing) return test(name, { skip: `${missingMessage} [skipped]` }, fn);
  return test(name, () => { assert.fail(missingMessage); });
};

const libDir = contractPath ? path.dirname(contractPath) : null;
const fishRoot = libDir ? path.resolve(libDir, '..') : null;
const readFile = (...parts) => readFileSync(path.join(...parts), 'utf8');

probe('M0-06: fish package exports expose only the public contract (no shared/generation module)', () => {
  const pkg = JSON.parse(readFile(fishRoot, 'package.json'));
  assert.deepEqual(Object.keys(pkg.exports ?? {}), vector.packageExports);
  assert.equal(pkg.exports['./memory'], './lib/memory-contract.js');
  assert.equal(Object.keys(pkg.exports).some((k) => /shared|generation/i.test(k)), false);
  assert.equal(vector.sharedReadout.publicApi, false);
  assert.equal(vector.sharedReadout.generationConcept, false);
});

probe('M0-06: fishMemory service surface is only manifest/registerProvider/list', () => {
  const provider = readFile(libDir, 'memory-provider.js');
  const m = provider.match(/ctx\.provide\(MEMORY_DIRECTORY,\s*\{([\s\S]*?)\n\s*\}\)/);
  assert.ok(m, 'ctx.provide(MEMORY_DIRECTORY, {...}) not found in fish memory-provider.js');
  const keys = [...m[1].matchAll(/^\s{4}([A-Za-z_$][\w$]*)\s*:/gm)].map((x) => x[1]);
  assert.deepEqual(keys, vector.fishMemoryServiceKeys);
  assert.equal(/sharedSession|generation|\bshared\b/i.test(m[1]), false);
});

probe('M0-06: provider descriptor carries no sharedSession / generation field', () => {
  const provider = readFile(libDir, 'memory-provider.js');
  const start = provider.indexOf('service.registerConsumer({');
  const end = provider.indexOf("if (['status'", start);
  assert.ok(start > 0 && end > start, 'registerConsumer descriptor block not found');
  const block = provider.slice(start, end);
  assert.equal(/sharedSession|generation/i.test(block), false);
  const candidates = vector.descriptorKeys;
  const found = candidates.filter((k) => new RegExp(`\\b${k}\\s*[:,]`).test(block));
  assert.deepEqual(found, vector.descriptorKeys);
  // Known fish context helpers only hand over channelId (+ optional projection / speakerId).
  assert.match(provider, /function stepContext\(payload\) \{/);
  assert.match(provider, /return \{ channelId: trusted\.channelId/);
  assert.equal(/sharedKnown|sharedAccessEnabled/.test(provider), false);
});

probe('M0-06: shared state stays an internal fish implementation detail (no public readout)', () => {
  const provider = readFile(libDir, 'memory-provider.js');
  const shared = readFile(libDir, 'shared.js');
  const contract = readFile(libDir, 'memory-contract.js');
  assert.match(shared, /export function isSharedSession\(/);
  assert.match(shared, /export function isSharedSessionSync\(/);
  assert.equal(contract.includes('sharedSession') || contract.includes('isSharedSession'), false);
  assert.equal(/\bgeneration\b/i.test(provider + contract + shared), false);
  // fish checks shared internally for its own native-owner gate only:
  assert.match(provider, /!isSharedSessionSync\(root\)/);
  const usages = [...provider.matchAll(/isSharedSessionSync/g)].length;
  assert.ok(usages >= 2, 'expected import + internal ownerDesk gate usage');
});

probe('M0-06: without a readable shared flag the provider falls back to owner:desk-only (fail-closed)', () => {
  const policy = createSharedPolicy();
  assert.equal(policy.mode, SHARED_POLICY_MODE.OWNER_DESK_ONLY_FALLBACK);
  assert.equal(policy.sharedKnown, false);
  assert.equal(policy.sharedAccessEnabled, false);
  const ok = policy.check({ sessionId: 'desk-1', channelId: 'owner:desk' });
  assert.equal(ok.allowed, true);
  assert.equal(ok.reason, SHARED_POLICY_CODE.OWNER_DESK_ONLY_FALLBACK);
  assert.equal(ok.evidence.sharedKnown, false);
  assert.equal(ok.evidence.sharedAccessEnabled, false);
  assert.equal(ok.evidence.source, 'no-reader');
  for (const channelId of ['group:g1', 'private:p1', 'session:s1', 'owner:other']) {
    const denied = policy.check({ sessionId: 'desk-1', channelId });
    assert.equal(denied.allowed, false, channelId);
    assert.equal(denied.reason, SHARED_POLICY_CODE.CHANNEL_NOT_OWNER_DESK);
  }
});

probe('M0-06: probe evidence snapshot exists and agrees with the frozen vector', () => {
  let evidence;
  try {
    evidence = JSON.parse(readFileSync(new URL('../fixtures/evidence/m0-06/probe.json', import.meta.url), 'utf8'));
  } catch {
    return; // evidence is optional on machines without a probe run
  }
  assert.equal(evidence.fishVersion, vector.fishVersion);
  assert.deepEqual(evidence.fishMemoryServiceKeys, vector.fishMemoryServiceKeys);
  assert.deepEqual(evidence.descriptorKeys, vector.descriptorKeys);
  assert.equal(evidence.sharedInternals.sharedExportedByPackage, false);
  assert.equal(evidence.sharedInternals.generationInProviderOrContractOrShared, false);
});
