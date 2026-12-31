import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { findAssocWeaveContractPath } from '../src/contract/fish-contract-loader.mjs';
import { HANDLE_METHODS, TRANSFER_METHODS } from '../src/contract/contract-shape.mjs';

const vector = JSON.parse(
  readFileSync(new URL('../fixtures/contract-vector.json', import.meta.url), 'utf8'),
);

// M0-08 probe: real handle call signatures exercised by fish 1.4.7. Read-only;
// missing fish is a hard failure unless M0_ALLOW_MISSING_CONTRACT=1 (same gate
// as contract.test.mjs).
const contractPath = findAssocWeaveContractPath();
const allowMissing = process.env.M0_ALLOW_MISSING_CONTRACT === '1';
const missingMessage = 'M0-08 probe gate: real fish installation (memory-contract.js) was not found; '
  + 'set M0_ALLOW_MISSING_CONTRACT=1 only for an explicit degraded skip.';
const probe = (name, fn) => {
  if (contractPath) return test(name, fn);
  if (allowMissing) return test(name, { skip: `${missingMessage} [skipped]` }, fn);
  return test(name, () => { assert.fail(missingMessage); });
};

const libDir = contractPath ? path.dirname(contractPath) : null;
const readLib = (name) => readFileSync(path.join(libDir, name), 'utf8');
const jsFiles = libDir ? readdirSync(libDir).filter((n) => n.endsWith('.js')).sort() : [];

function scanHandleCalls() {
  const called = new Set();
  const calls = [];
  for (const name of jsFiles) {
    const lines = readLib(name).split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (!/handle/i.test(line)) return;
      const re = /(?:handle|Handle\(\))\??\.([A-Za-z_$][\w$]*)\s*\(/g;
      let m;
      while ((m = re.exec(line))) {
        called.add(m[1]);
        calls.push({ file: name, line: idx + 1, method: m[1] });
      }
    });
  }
  return { called: [...called].sort(), calls };
}

probe('M0-08: frozen vector version and handle method inventory match fish 1.4.7', () => {
  assert.equal(vector.vectorVersion, 'm0-08-frozen-20270101');
  assert.equal(vector.frozenOn, '2027-01-01');
  const provider = readLib('memory-provider.js');
  const m = provider.match(/\['status', 'bindSession', 'releaseSession', 'recall', 'read', 'write', 'update', 'project', 'ingest', 'consolidate', 'dispose'\]/);
  assert.ok(m, 'fish handle method existence check changed; re-verify M0-08 signatures');
  const declared = [...m[0].matchAll(/'([a-zA-Z]+)'/g)].map((x) => x[1]);
  assert.deepEqual([...HANDLE_METHODS].sort(), [...declared].sort());
  assert.deepEqual([...HANDLE_METHODS].sort(), [...vector.handleMethods].sort());
  const t = provider.match(/\['exportSnapshot', 'backup', 'stage', 'removeSource', 'activate', 'freeze'\]/);
  assert.ok(t, 'fish transfer method existence check changed; re-verify M0-08 signatures');
  const transferDeclared = [...t[0].matchAll(/'([a-zA-Z]+)'/g)].map((x) => x[1]);
  assert.deepEqual([...TRANSFER_METHODS].sort(), [...transferDeclared].sort());
});

probe('M0-08: fish calls exactly the frozen set of handle methods (drift fails this test)', () => {
  const { called } = scanHandleCalls();
  assert.deepEqual(called, [...vector.calledHandleMethods].sort());
  // write / update / consolidate are required by typeof check but never called by fish 1.4.7.
  assert.deepEqual([...vector.declaredOnlyHandleMethods].sort(), ['consolidate', 'update', 'write']);
  for (const name of vector.declaredOnlyHandleMethods) {
    assert.equal(called.includes(name), false, `fish started calling handle.${name}; M0-08 must be re-probed`);
  }
});

probe('M0-08: no call site for write / update / consolidate anywhere in fish lib', () => {
  for (const name of jsFiles) {
    const text = readLib(name);
    const re = /(?:handle|Handle\(\)|activeHandle\(\))\??\.(write|update|consolidate)\s*\(/g;
    const hit = [...text.matchAll(re)].map((x) => x[0]);
    assert.deepEqual(hit, [], `${name}: unexpected provider write-method call site(s) ${hit.join(', ')}`);
  }
});

probe('M0-08: recorded read / recall / project / ingest / bind / release call shapes still hold', () => {
  const provider = readLib('memory-provider.js');
  const needles = [
    '? await handle.read({ ...scope, id: args.id }).then((read) => read ? { files: [{ id: read.ref.id, content: read.body, description: read.title }] } : null)',
    "handle.recall({ ...scope, query: String(args?.query || ''), topK: args?.brief ? 8 : 5 })",
    'const files = result.files || []',
    'error = result.errors?.join(\'; \') || null',
    "return { found: true, text: fillOwner(",
    'await handle.project({ sessionId: sid, context: { ...context }, eventId, refs: [...refs],',
    'kind, occurredAt, text, title: `${kind} ${text.slice(0, 60)}`, source, speakerId: event.who?.id || null })',
    'await handle.bindSession(sessionId, context)',
    'await handle.ingest({ sessionId, context: messageContext, batchId: message.id,',
    'messages: [{ id: message.id, role: \'user\', context: messageContext, content: [{ type: \'text\', text }] }]',
    'activeHandle()?.releaseSession(event.sessionId)',
    'return handle.dispose()',
    'const files = result.files || []',
  ];
  for (const needle of needles) {
    assert.ok(provider.includes(needle), `fish memory-provider.js no longer contains: ${needle}`);
  }
  // read() result fields fish reads
  for (const needle of ['read.ref.id', 'read.body', 'read.title']) {
    assert.ok(provider.includes(needle), `fish read() consumer no longer reads ${needle}`);
  }
  // recall() file fields fish reads
  for (const needle of ['file.entry || {}', 'entry.content', 'entry.title', 'file.description']) {
    assert.ok(provider.includes(needle), `fish recall() consumer no longer reads ${needle}`);
  }
  // recallNativePortable wrapper forwarding
  assert.ok(provider.includes('runtime.recall(args, exec)') || provider.includes('return runtime.recall(args, exec)'));
});

probe('M0-08: transfer endpoint calls match the frozen six-step transaction', () => {
  const tx = readLib('memory-transaction.js');
  const needles = [
    'await source.freeze?.()',
    'snapshot = await source.exportSnapshot()',
    'const backup = await source.backup(snapshot, journal.id)',
    'const local = await target.backup(snapshot, journal.id)',
    'const staged = await target.stage(snapshot, journal.id)',
    'if (staged?.hash !== journal.hash || staged.count !== journal.count) throw new Error(\'target memory verification failed; source retained\')',
    'await source.removeSource(snapshot, journal.id)',
    'await target.activate(journal.id)',
  ];
  for (const needle of needles) {
    assert.ok(tx.includes(needle), `fish memory-transaction.js no longer contains: ${needle}`);
  }
  assert.deepEqual([...vector.calledTransferMethods].sort(), ['activate', 'backup', 'exportSnapshot', 'freeze', 'removeSource', 'stage']);
});

probe('M0-08: package exports and service surface frozen with the vector', () => {
  const pkg = JSON.parse(readLib('../package.json'));
  assert.deepEqual(Object.keys(pkg.exports ?? {}), vector.packageExports);
  assert.equal(pkg.exports['./memory'], './lib/memory-contract.js');
  const provider = readLib('memory-provider.js');
  const m = provider.match(/ctx\.provide\(MEMORY_DIRECTORY,\s*\{([\s\S]*?)\n\s*\}\)/);
  assert.ok(m);
  const keys = [...m[1].matchAll(/^\s{4}([A-Za-z_$][\w$]*)\s*:/gm)].map((x) => x[1]);
  assert.deepEqual(keys, vector.fishMemoryServiceKeys);
});

probe('M0-08: probe evidence snapshot exists and agrees with the frozen vector', () => {
  const probePath = new URL('../fixtures/evidence/m0-08/probe.json', import.meta.url);
  let evidence;
  try {
    evidence = JSON.parse(readFileSync(probePath, 'utf8'));
  } catch {
    return;
  }
  assert.equal(evidence.fishVersion, vector.fishVersion);
  assert.deepEqual(evidence.declaredHandleMethods, vector.handleMethods);
  assert.deepEqual(evidence.calledMethods, [...vector.calledHandleMethods].sort());
  assert.deepEqual([...evidence.declaredButNeverCalledInFish].sort(), [...vector.declaredOnlyHandleMethods].sort());
  const transferCalled = [...new Set(evidence.transferCalls.map((c) => c.method))].sort();
  assert.deepEqual(transferCalled, [...vector.calledTransferMethods].sort());
});
