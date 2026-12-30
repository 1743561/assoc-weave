import test from 'node:test';
import assert from 'node:assert/strict';

import { IdempotencyLedger, MemoryRuleError, stableStringify } from '../src/index.mjs';

function isCode(code) {
  return (error) => error instanceof MemoryRuleError && error.code === code;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// stableStringify
// ---------------------------------------------------------------------------

test('stableStringify: sorts object keys recursively and is key-order independent', () => {
  assert.equal(
    stableStringify({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } }),
    '{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}',
  );
  assert.equal(stableStringify({ a: 1, b: { y: 2, x: 1 } }), stableStringify({ b: { x: 1, y: 2 }, a: 1 }));
});

test('stableStringify: array order matters', () => {
  assert.notEqual(stableStringify([1, 2]), stableStringify([2, 1]));
  assert.equal(stableStringify([1, { b: 2, a: 1 }]), '[1,{"a":1,"b":2}]');
});

test('stableStringify: primitives, JSON omissions and Date', () => {
  assert.equal(stableStringify(null), 'null');
  assert.equal(stableStringify(true), 'true');
  assert.equal(stableStringify(12.5), '12.5');
  assert.equal(stableStringify('a"b'), '"a\\"b"');
  assert.equal(stableStringify(undefined), '@undefined');
  assert.notEqual(stableStringify(undefined), stableStringify(null));
  assert.equal(stableStringify({ keep: 1, drop: undefined, alsoDrop: () => 1 }), '{"keep":1}');
  assert.equal(stableStringify([1, undefined, () => 2]), '[1,null,null]');
  assert.equal(stableStringify(new Date('2026-01-01T00:00:00.000Z')), '"2026-01-01T00:00:00.000Z"');
  assert.equal(stableStringify({ when: new Date('2026-01-01T00:00:00.000Z') }), '{"when":"2026-01-01T00:00:00.000Z"}');
});

test('stableStringify: type tags distinguish boxed primitives and top-level function/symbol from JSON values', () => {
  assert.equal(stableStringify(new Number(1)), '@boxed:number:1');
  assert.equal(stableStringify(new String('x')), '@boxed:string:"x"');
  assert.equal(stableStringify(new Boolean(true)), '@boxed:boolean:true');
  assert.equal(stableStringify({ n: new Number(1) }), '{"n":@boxed:number:1}');
  assert.equal(stableStringify([new Boolean(false)]), '[@boxed:boolean:false]');
  assert.equal(stableStringify(Object(Symbol('x'))), '@boxed:symbol:"x"');

  for (const [boxed, primitive] of [
    [new Number(1), 1],
    [new String('x'), 'x'],
    [new Boolean(true), true],
  ]) {
    assert.notEqual(stableStringify(boxed), stableStringify(primitive));
    assert.notEqual(stableStringify(boxed), '{}');
  }

  assert.equal(stableStringify(function named() {}), '@function');
  assert.equal(stableStringify(Symbol('x')), '@symbol');
  for (const special of [undefined, function special() {}, Symbol('x')]) {
    assert.notEqual(stableStringify(special), stableStringify(null));
    assert.notEqual(stableStringify(special), 'null');
  }
  assert.throws(() => stableStringify(Object(1n)), isCode('INVALID'));
});

test('stableStringify: rejects unsupported values with MemoryRuleError(INVALID)', () => {
  const cyclic = { a: 1 };
  cyclic.self = cyclic;
  const cyclicArray = [];
  cyclicArray.push(cyclicArray);
  for (const bad of [cyclic, cyclicArray, NaN, Infinity, -Infinity, 1n, new Map(), new Set()]) {
    assert.throws(() => stableStringify(bad), isCode('INVALID'));
  }
  assert.throws(() => stableStringify(new Date('not-a-date')), isCode('INVALID'));
});

// ---------------------------------------------------------------------------
// execute: replay and conflict
// ---------------------------------------------------------------------------

test('execute: the first call runs fn; same opKey+method+payload replays the cached result', async () => {
  const ledger = new IdempotencyLedger();
  let calls = 0;
  const request = { opKey: 'op-1', method: 'write', payload: { text: 'hello', n: 1 } };
  const fn = async () => {
    calls += 1;
    return { id: 'rec-1', created: true };
  };

  const first = await ledger.execute(request, fn);
  const second = await ledger.execute(request, fn);

  assert.equal(calls, 1);
  assert.deepEqual(first, { replayed: false, result: { id: 'rec-1', created: true } });
  assert.equal(second.replayed, true);
  assert.deepEqual(second.result, first.result);
});

test('execute: payloads with object keys in a different order are the same payload', async () => {
  const ledger = new IdempotencyLedger();
  let calls = 0;
  const fn = async () => {
    calls += 1;
    return 'ok';
  };
  await ledger.execute(
    { opKey: 'op-order', method: 'write', payload: { a: 1, nested: { x: 1, y: 2 } } },
    fn,
  );
  const replay = await ledger.execute(
    { opKey: 'op-order', method: 'write', payload: { nested: { y: 2, x: 1 }, a: 1 } },
    fn,
  );
  assert.equal(calls, 1);
  assert.deepEqual(replay, { replayed: true, result: 'ok' });
});

test('execute: same opKey with a different payload throws OPKEY_CONFLICT and does not run fn', async () => {
  const ledger = new IdempotencyLedger();
  let calls = 0;
  const fn = async () => {
    calls += 1;
    return 'first-result';
  };
  await ledger.execute({ opKey: 'op-conflict', method: 'write', payload: { a: 1 } }, fn);
  assert.equal(calls, 1);

  await assert.rejects(
    ledger.execute(
      { opKey: 'op-conflict', method: 'write', payload: { a: 2 } },
      async () => {
        calls += 10;
        return 'wrong';
      },
    ),
    isCode('OPKEY_CONFLICT'),
  );
  assert.equal(calls, 1, 'the conflicting call must not execute fn');

  // The original cached result is still intact.
  const replay = await ledger.execute(
    { opKey: 'op-conflict', method: 'write', payload: { a: 1 } },
    async () => {
      calls += 10;
      return 'never';
    },
  );
  assert.deepEqual(replay, { replayed: true, result: 'first-result' });
  assert.equal(calls, 1);
});

test('execute: same opKey with a different method is also OPKEY_CONFLICT', async () => {
  const ledger = new IdempotencyLedger();
  let calls = 0;
  const payload = { recordId: 'rec-1' };
  await ledger.execute({ opKey: 'op-method', method: 'write', payload }, async () => {
    calls += 1;
    return 'ok';
  });
  await assert.rejects(
    ledger.execute({ opKey: 'op-method', method: 'touch', payload }, async () => {
      calls += 1;
      return 'wrong';
    }),
    isCode('OPKEY_CONFLICT'),
  );
  assert.equal(calls, 1);
});

test('execute: different opKeys with the same payload are independent', async () => {
  const ledger = new IdempotencyLedger();
  let calls = 0;
  const payload = { a: 1 };
  const fn = async () => {
    calls += 1;
    return calls;
  };
  const one = await ledger.execute({ opKey: 'op-a', method: 'write', payload }, fn);
  const two = await ledger.execute({ opKey: 'op-b', method: 'write', payload }, fn);
  assert.deepEqual(one, { replayed: false, result: 1 });
  assert.deepEqual(two, { replayed: false, result: 2 });
  assert.equal(calls, 2);
});

test('execute: null and undefined payloads get distinct keys (no null collision)', async () => {
  const ledger = new IdempotencyLedger();
  let calls = 0;
  const fn = async () => {
    calls += 1;
    return 'ok';
  };
  const request = { opKey: 'op-payload-types', method: 'write', payload: null };
  await ledger.execute(request, fn);
  await assert.rejects(
    ledger.execute({ ...request, payload: undefined }, fn),
    isCode('OPKEY_CONFLICT'),
  );
  assert.equal(calls, 1);

  // Boxed primitives also stop colliding with plain objects.
  const boxed = { opKey: 'op-boxed', method: 'write', payload: new Number(1) };
  const plain = await ledger.execute(boxed, fn);
  assert.deepEqual(plain, { replayed: false, result: 'ok' });
  assert.equal(calls, 2);
  await assert.rejects(
    ledger.execute({ ...boxed, payload: {} }, async () => 'ok'),
    (error) => error instanceof MemoryRuleError && error.code === 'OPKEY_CONFLICT',
  );
  assert.equal(calls, 2);
});

// ---------------------------------------------------------------------------
// execute: concurrent in-flight behaviour
// ---------------------------------------------------------------------------

test('execute: concurrent same opKey+payload runs fn once and both callers get the same result', async () => {
  const ledger = new IdempotencyLedger();
  const gate = deferred();
  let calls = 0;
  const request = { opKey: 'op-concurrent', method: 'touch', payload: { recordId: 'rec-1' } };

  const p1 = ledger.execute(request, async () => {
    calls += 1;
    await gate.promise;
    return { applied: true, from: 'first-fn' };
  });
  const p2 = ledger.execute(request, async () => {
    calls += 1;
    await gate.promise;
    return { applied: false, from: 'second-fn' };
  });

  await Promise.resolve();
  assert.equal(calls, 1, 'the second call must join the in-flight record, not run fn');
  gate.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);

  assert.equal(calls, 1);
  assert.equal(r1.replayed, false);
  assert.equal(r2.replayed, true);
  assert.deepEqual(r1.result, r2.result);
  assert.deepEqual(r1.result, { applied: true, from: 'first-fn' });
  assert.strictEqual(r1.result, r2.result, 'joiners receive the same cached result value');
});

test('execute: many concurrent duplicates share a single execution', async () => {
  const ledger = new IdempotencyLedger();
  const gate = deferred();
  let calls = 0;
  const request = { opKey: 'op-many', method: 'write', payload: { n: 5 } };
  const invocations = Array.from({ length: 7 }, (_, index) =>
    ledger.execute(request, async () => {
      calls += 1;
      await gate.promise;
      return { winner: calls, caller: index };
    }),
  );
  await Promise.resolve();
  assert.equal(calls, 1);
  gate.resolve();
  const results = await Promise.all(invocations);

  assert.equal(calls, 1);
  assert.equal(results[0].replayed, false);
  for (const entry of results.slice(1)) assert.equal(entry.replayed, true);
  for (const entry of results) assert.deepEqual(entry.result, { winner: 1, caller: 0 });
});

test('execute: a concurrent call with a different payload is rejected while fn is in flight', async () => {
  const ledger = new IdempotencyLedger();
  const gate = deferred();
  let calls = 0;
  const request = { opKey: 'op-inflight-conflict', method: 'write', payload: { a: 1 } };
  const p1 = ledger.execute(request, async () => {
    calls += 1;
    await gate.promise;
    return 'first';
  });
  await assert.rejects(
    ledger.execute(
      { ...request, payload: { a: 2 } },
      async () => {
        calls += 100;
        return 'wrong';
      },
    ),
    isCode('OPKEY_CONFLICT'),
  );
  assert.equal(calls, 1);
  gate.resolve();
  assert.deepEqual(await p1, { replayed: false, result: 'first' });
});

test('execute: failure is not cached; a later retry with the same opKey runs fn again', async () => {
  const ledger = new IdempotencyLedger();
  let calls = 0;
  const request = { opKey: 'op-retry', method: 'write', payload: { a: 1 } };
  const boom = new Error('boom');

  await assert.rejects(
    ledger.execute(request, async () => {
      calls += 1;
      throw boom;
    }),
    (error) => error === boom,
  );
  assert.equal(calls, 1);

  const retried = await ledger.execute(request, async () => {
    calls += 1;
    return 'recovered';
  });
  assert.deepEqual(retried, { replayed: false, result: 'recovered' });
  assert.equal(calls, 2);

  const replay = await ledger.execute(request, async () => {
    calls += 1;
    return 'should-not-run';
  });
  assert.deepEqual(replay, { replayed: true, result: 'recovered' });
  assert.equal(calls, 2);
});

test('execute: failed in-flight callers all see the rejection, and the next call can retry', async () => {
  const ledger = new IdempotencyLedger();
  const gate = deferred();
  let calls = 0;
  const request = { opKey: 'op-concurrent-fail', method: 'write', payload: { a: 1 } };
  const p1 = ledger.execute(request, async () => {
    calls += 1;
    await gate.promise;
    throw new Error('boom');
  });
  const p2 = ledger.execute(request, async () => {
    calls += 1;
    return 'should-not-run';
  });
  await Promise.resolve();
  assert.equal(calls, 1);
  gate.resolve();
  const settled = await Promise.allSettled([p1, p2]);
  assert.equal(settled[0].status, 'rejected');
  assert.equal(settled[1].status, 'rejected');
  assert.equal(settled[1].reason.message, 'boom');
  assert.equal(calls, 1);

  const retry = await ledger.execute(request, async () => {
    calls += 1;
    return 'ok-now';
  });
  assert.deepEqual(retry, { replayed: false, result: 'ok-now' });
  assert.equal(calls, 2);
});

// ---------------------------------------------------------------------------
// execute: input validation
// ---------------------------------------------------------------------------

test('execute: invalid request / missing fn are MemoryRuleError(INVALID)', async () => {
  const ledger = new IdempotencyLedger();
  const fn = async () => 'ok';
  for (const request of [
    null,
    undefined,
    [],
    'op-key',
    { opKey: '', method: 'write', payload: {} },
    { opKey: '   ', method: 'write', payload: {} },
    { opKey: '\u200B', method: 'write', payload: {} },
    { opKey: 'op', method: '', payload: {} },
    { opKey: 'op', method: '\u200B', payload: {} },
    { opKey: 'op', method: 42, payload: {} },
  ]) {
    await assert.rejects(ledger.execute(request, fn), isCode('INVALID'), JSON.stringify(request));
  }
  await assert.rejects(
    ledger.execute({ opKey: 'op-fn', method: 'write', payload: {} }, null),
    isCode('INVALID'),
  );
});

test('execute: an invalid payload does not poison the opKey', async () => {
  const ledger = new IdempotencyLedger();
  await assert.rejects(
    ledger.execute({ opKey: 'op-bad-payload', method: 'write', payload: { n: NaN } }, async () => 'x'),
    isCode('INVALID'),
  );
  const good = await ledger.execute(
    { opKey: 'op-bad-payload', method: 'write', payload: { n: 1 } },
    async () => 'good',
  );
  assert.deepEqual(good, { replayed: false, result: 'good' });
});
