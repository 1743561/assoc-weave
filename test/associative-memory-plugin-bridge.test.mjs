import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import {
  installHostBridge,
  sessionIdOf,
  latestHumanText,
} from '../src/plugin/host-bridge.mjs';

const T0 = '2027-05-01T09:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSION = 'bridge-desk-session';
const GROUP_SESSION = 'bridge-group-session';
const HER_WORDS = '渡鸦真的记得住人脸吗？我想知道能记多久。';
const GIST = '渡鸦能记住人脸，实验记录持续数年';

let seq = 0;

function makeDescriptor(world) {
  const ledger = [
    { id: SESSION, context: { channelId: OWNER_DESK } },
    { id: GROUP_SESSION, context: { channelId: 'group:g1' } },
  ];
  const descriptor = {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:bridge-test',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'bridge-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => true,
    isPaused: () => false,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => ledger.some((row) => row.id === id),
    sessions: () => ledger,
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r-bridge' }),
    transferStatus: () => null,
    sessionContext: (sessionId) => ({ channelId: world.contextChannel(sessionId) }),
    beforeMemoryStep: async (payload) => {
      world.beforeCalls.push({ sessionId: sessionIdOf(payload), hasDecision: Array.isArray(payload?.decision?.messages) });
      if (world.beforeThrows) throw new Error('before boom');
      const sid = sessionIdOf(payload);
      const projection = descriptor.contextForStep(payload)?.projection ?? null;
      if (sid === SESSION) {
        world.handle.bindSession(sid, { channelId: OWNER_DESK, ...(projection ? { projection } : {}) });
      }
    },
    contextForStep: (payload) => {
      if (world.contextThrows) throw new Error('context boom');
      return {
        channelId: world.contextChannel(sessionIdOf(payload)),
        projection: { turnId: world.turnId, sections: [], context: [] },
      };
    },
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
  return descriptor;
}

function makeWorld(t, options = {}) {
  const clock = { now: T0 };
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => clock.now });
  t.after(() => repo.close());
  const provider = createAssociativeMemoryProvider({ repository: repo, now: () => clock.now });
  t.after(() => provider.close());

  const world = {
    handle: null,
    turnId: 'turn-1',
    beforeCalls: [],
    beforeThrows: false,
    contextThrows: false,
    warnings: [],
    hooks: new Map(),
    tools: new Map(),
    effects: [],
    registered: false,
    contextChannel: (sessionId) => (sessionId === GROUP_SESSION ? 'group:g1' : OWNER_DESK),
    // FM-04: host-owned per-turn prefetch switch + audience verdict.
    hostPolicy: {
      prefetchEnabled: true,
      audienceVerdict: () => ({ ownerOnly: true }),
    },
  };
  const descriptor = makeDescriptor(world);

  const toolsService = {
    register(definition) {
      world.tools.set(definition.name, definition);
      return () => world.tools.delete(definition.name);
    },
  };
  const directory = {
    manifest: { protocol: 'dsh.memory-integration', version: 1, consumer: 'dsh-fish' },
    registerProvider(p) {
      world.registered = true;
      const handle = p.registerConsumer(descriptor);
      world.handle = handle;
      return () => { world.unregistered = true; try { handle.dispose(); } catch { /* ignore */ } };
    },
    list: () => [{ id: 'associative-memory-m1' }],
  };
  const services = { tools: toolsService, fishMemory: directory };
  const ctx = {
    logger: { info() {}, warn(message) { world.warnings.push(String(message)); } },
    inject(deps, callback) {
      if (!deps.every((dep) => Object.hasOwn(services, dep))) return;
      const scope = {
        get: (key) => services[key],
        effect: (fn) => world.effects.push(fn),
      };
      callback(scope);
    },
    on(event, handler) {
      const list = world.hooks.get(event) ?? [];
      list.push(handler);
      world.hooks.set(event, list);
      return () => {
        const current = world.hooks.get(event) ?? [];
        world.hooks.set(event, current.filter((item) => item !== handler));
      };
    },
    tools: toolsService,
    effect(fn) { world.effects.push(fn); },
  };

  const bridge = installHostBridge(ctx, provider, options.bridgeOptions ?? (options.omitHostPolicy ? {} : {
    hostPolicy: {
      prefetchEnabled: () => world.hostPolicy.prefetchEnabled,
      audienceVerdict: (payload, info) => world.hostPolicy.audienceVerdict(payload, info),
    },
  }));
  // Simulate fish's fishMemory service calling registerProvider(provider):
  // that is what invokes our wrapped provider.registerConsumer(descriptor).
  directory.registerProvider(provider);
  t.after(() => {
    try { bridge.close(); } catch { /* ignore */ }
    for (const fn of world.effects.reverse()) {
      try { const off = fn(); if (typeof off === 'function') off(); } catch { /* ignore */ }
    }
  });

  function seedRecord() {
    const scope = { sessionId: SESSION, context: { channelId: OWNER_DESK } };
    const opened = world.handle.write({
      ...scope,
      action: 'open_question',
      request: {
        opKey: `bridge-open-${++seq}`,
        herWords: HER_WORDS,
        whyInteresting: '想知道渡鸦记忆',
        gap: { known: ['会认人'], missing: '能记多久', guesses: [] },
        whyNow: 'host bridge test',
      },
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const appraised = world.handle.write({
      ...scope,
      action: 'appraise_and_commit',
      request: {
        opKey: `bridge-appraise-${++seq}`,
        questionId: opened.questionId,
        herWords: '原来能记好几年',
        curious: true,
        decision: 'commit',
        resolved: false,
        candidate: { kind: 'semantic', gist: GIST },
      },
    });
    assert.equal(appraised.ok, true, JSON.stringify(appraised));
    return appraised.recordId;
  }

  return { db, repo, provider, descriptor, world, bridge, seedRecord };
}

function decisionWithHuman(text = HER_WORDS) {
  return {
    kind: 'enter',
    messages: [
      { id: 'human-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
    ],
  };
}

test('host bridge: pre-step calls beforeMemoryStep + projectForStep and injects one provider-marked projection; dedupes same turn', async (t) => {
  const { world, seedRecord, bridge } = makeWorld(t);
  assert.equal(world.registered, true);
  assert.equal(world.tools.has('assocmem_touch'), true, 'tool must be registered');
  world.handle.bindSession(SESSION, { channelId: OWNER_DESK });
  const recordId = seedRecord();
  const handlers = world.hooks.get('agent/pre-step') ?? [];
  assert.equal(handlers.length, 1);
  const handler = handlers[0];

  const input = decisionWithHuman();
  const snapshotBefore = structuredClone(input);
  let nextCalls = 0;
  const out = await handler(
    { agent: { session: { header: { id: SESSION } } }, step: 1 },
    async () => { nextCalls += 1; return input; },
  );
  assert.equal(nextCalls, 1);
  assert.deepEqual(input, snapshotBefore, 'decision input must not be mutated');
  assert.equal(world.beforeCalls.length, 1);
  assert.deepEqual(world.beforeCalls[0], { sessionId: SESSION, hasDecision: true });
  assert.equal(out.kind, 'enter');
  assert.equal(out.messages.length, 2);
  assert.equal(out.messages[0].id, 'human-1');
  const injected = out.messages[1];
  assert.equal(injected.role, 'user');
  assert.equal(injected.source.kind, 'plugin:dsh-fish-associative-memory');
  assert.equal(injected.source.form, 'memory-projection');
  assert.equal(injected.source.turnId, 'turn-1');
  assert.equal(injected.source.provider, 'associative-memory-m1');
  assert.equal(injected.content[0].type, 'text');
  assert.ok(injected.content[0].text.includes('回忆线索'), 'projection text should carry the provider clue header');
  assert.ok(typeof injected.id === 'string' && injected.id.length > 0);

  // The same turn + same projection text is not injected again.
  const again = await handler(
    { agent: { session: { header: { id: SESSION } } }, step: 2 },
    async () => decisionWithHuman(),
  );
  assert.equal(again.messages.length, 1);
  assert.equal(world.beforeCalls.length, 2);

  // A new authoritative fish turn injects again.
  world.turnId = 'turn-2';
  const nextTurn = await handler(
    { agent: { session: { header: { id: SESSION } } }, step: 1 },
    async () => decisionWithHuman(),
  );
  assert.equal(nextTurn.messages.length, 2);
  assert.equal(nextTurn.messages[1].source.turnId, 'turn-2');

  // The shown record is now in the turn's shownRecordIds (touch gate source).
  const turn = world.handle.internal.getTurnContext({ sessionId: SESSION, context: { channelId: OWNER_DESK } });
  assert.ok(turn && turn.shownRecordIds.includes(recordId));
  assert.equal(bridge.__debug().consumers, 1);
});

test('host bridge: non-owner / no-clue / errors return the original decision unchanged', async (t) => {
  const { world, seedRecord } = makeWorld(t);
  world.handle.bindSession(SESSION, { channelId: OWNER_DESK });
  seedRecord();
  const handler = world.hooks.get('agent/pre-step')[0];

  // Group session: descriptor owns it, but Session Gate refuses group:g1; no injection.
  const groupDecision = decisionWithHuman();
  const groupOut = await handler(
    { agent: { session: { header: { id: GROUP_SESSION } } } },
    async () => groupDecision,
  );
  assert.equal(groupOut, groupDecision);
  assert.equal(groupOut.messages.length, 1);

  // Unknown session: no consumer, no hook work.
  const unknownDecision = decisionWithHuman();
  const unknownOut = await handler(
    { agent: { session: { header: { id: 'not-ours' } } } },
    async () => unknownDecision,
  );
  assert.equal(unknownOut, unknownDecision);

  // beforeMemoryStep throwing must not break the turn; projection still runs.
  world.beforeThrows = true;
  const recovered = await handler(
    { agent: { session: { header: { id: SESSION } } } },
    async () => decisionWithHuman(),
  );
  assert.equal(recovered.messages.length, 2);
  assert.ok(world.warnings.some((line) => line.includes('beforeMemoryStep failed')));

  // contextForStep throwing + no binding proof: returns decision unchanged, no throw.
  world.contextThrows = true;
  world.handle.releaseSession(SESSION);
  const noContext = await handler(
    { agent: { session: { header: { id: SESSION } } } },
    async () => decisionWithHuman('没有任何线索的闲聊'),
  );
  assert.equal(noContext.messages.length, 1);

  // next() rejecting propagates like any host hook failure (not swallowed).
  await assert.rejects(
    handler({ agent: { session: { header: { id: SESSION } } } }, async () => { throw new Error('host next failed'); }),
    /host next failed/,
  );
});

test('host bridge: assocmem_touch tool forwards sessionId/context and works via handle.internal', async (t) => {
  const { repo, world, bridge, seedRecord } = makeWorld(t);
  world.handle.bindSession(SESSION, { channelId: OWNER_DESK });
  const recordId = seedRecord();
  const tool = world.tools.get('assocmem_touch');
  assert.equal(tool.name, 'assocmem_touch');
  assert.equal(tool.parameters.type, 'object');
  assert.equal(tool.output.schema.type, 'object');

  const result = await tool.execute(
    { recordId, via: 'self_recall', success: true, sourceRef: 'chat:bridge-test-1' },
    { callId: 'call-1', agent: { session: { header: { id: SESSION } } } },
  );
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.applied, true, JSON.stringify(result));
  assert.equal(result.via, 'self_recall');
  assert.equal(result.attestation, 'self_report');
  assert.equal(result.recordId, recordId);
  assert.ok(typeof result.touchId === 'string' && result.touchId.length > 0);

  // Same attemptId (the host callId default) replays instead of double-applying.
  const replay = await tool.execute(
    { recordId, via: 'self_recall', success: true, sourceRef: 'chat:bridge-test-1' },
    { callId: 'call-1', agent: { session: { header: { id: SESSION } } } },
  );
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  const touches = repo.findTouches({ recordId });
  assert.equal(touches.length, 1);
  assert.equal(repo.getRecord(recordId).touchCount, 1);

  // Output render is plain text JSON for the model.
  const blocks = tool.output.render({}, result);
  assert.equal(blocks[0].type, 'text');
  assert.equal(JSON.parse(blocks[0].text).touchId, result.touchId);

  // No session / non-owner session / missing handler are fail-closed.
  const noSession = await tool.execute({ recordId, via: 'self_recall', success: true, sourceRef: 'x' }, {});
  assert.equal(noSession.ok, false);
  assert.equal(noSession.code, 'NOT_OWNER');

  const sessionless = await tool.execute({}, { sessionId: 'not-ours', callId: 'call-2' });
  assert.equal(sessionless.ok, false);
  assert.equal(sessionless.code, 'NOT_OWNER');

  // unregister (off) disposes the handle through our wrapper and removes the consumer.
  world.handle.dispose();
  assert.equal(bridge.__debug().consumers, 0);
  const afterDispose = await tool.execute(
    { recordId, via: 'self_recall', success: true, sourceRef: 'x' },
    { callId: 'call-3', agent: { session: { header: { id: SESSION } } } },
  );
  assert.equal(afterDispose.ok, false);
  assert.equal(afterDispose.code, 'NOT_OWNER');
});

test('host bridge helpers: sessionIdOf/latestHumanText accept host shapes and ignore plugin messages', () => {
  assert.equal(sessionIdOf({ agent: { session: { header: { id: 's1' } } } }), 's1');
  assert.equal(sessionIdOf({ agent: { session: { id: 's2' } } }), 's2');
  assert.equal(sessionIdOf({ session: { header: { id: 's3' } } }), 's3');
  assert.equal(sessionIdOf({ sessionId: 's4' }), 's4');
  assert.equal(sessionIdOf({}), null);

  const messages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    { role: 'user', source: { kind: 'plugin:dsh-fish' }, content: [{ type: 'text', text: 'fish injected' }] },
    { role: 'user', source: { kind: 'plugin:dsh-fish-associative-memory' }, content: [{ type: 'text', text: 'memory projection' }] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '最新的人类消息' }, { type: 'image' }] },
  ];
  assert.equal(latestHumanText(messages), '最新的人类消息');
  assert.equal(latestHumanText([]), '');
  assert.equal(latestHumanText('not-an-array'), '');
});

// ---------------------------------------------------------------------------
// FM-04 — automatic projection must reuse the host prefetch switch and the
// per-turn audience verdict; no valid verdict => no injection (fail closed).
// ---------------------------------------------------------------------------

test('FM-04: host bridge gates automatic projection on prefetch + audience verdict (pure owner / prefetch off / shared guest / unavailable)', async (t) => {
  const { world, seedRecord, bridge } = makeWorld(t);
  world.handle.bindSession(SESSION, { channelId: OWNER_DESK });
  seedRecord();
  const handler = world.hooks.get('agent/pre-step')[0];

  const verdictCalls = [];
  world.hostPolicy.audienceVerdict = (payload, info) => {
    verdictCalls.push({ sessionId: info?.sessionId, tool: info?.tool });
    return { ownerOnly: true };
  };

  const call = async (step, text = HER_WORDS) => handler(
    { agent: { session: { header: { id: SESSION } } }, step },
    async () => decisionWithHuman(text),
  );

  // 1. Pure owner turn: explicit prefetch=true + ownerOnly=true → inject.
  world.turnId = 'turn-fm04-owner';
  const owner = await call(1);
  assert.equal(owner.messages.length, 2, 'pure owner should receive the projection');
  assert.equal(owner.messages[1].source.kind, 'plugin:dsh-fish-associative-memory');
  assert.deepEqual(verdictCalls.at(-1), { sessionId: SESSION, tool: 'her_recall' });
  let stats = bridge.__debug().stats;
  assert.equal(stats.injected >= 1, true);
  const beforeCallsAfterOwner = world.beforeCalls.length;

  // 2. Host prefetch switch off: no projection, but beforeMemoryStep still ran.
  world.hostPolicy.prefetchEnabled = false;
  world.turnId = 'turn-fm04-prefetch-off';
  const prefetchOff = await call(1);
  assert.equal(prefetchOff.messages.length, 1, 'prefetch=false must skip automatic injection');
  assert.equal(world.beforeCalls.length, beforeCallsAfterOwner + 1,
    'session binding / ingest still runs when prefetch is off');
  stats = bridge.__debug().stats;
  assert.equal(stats.prefetchBlocked, 1);
  assert.equal(stats.lastBlockedReason, 'prefetch-off');
  world.hostPolicy.prefetchEnabled = true;

  // 3. Shared/guest turn: host verdict ownerOnly=false → no projection.
  world.hostPolicy.audienceVerdict = () => ({ ownerOnly: false, room: 'group:g1' });
  world.turnId = 'turn-fm04-shared';
  const shared = await call(1);
  assert.equal(shared.messages.length, 1, 'ownerOnly=false must skip automatic injection');
  stats = bridge.__debug().stats;
  assert.equal(stats.audienceBlocked, 1);
  assert.equal(stats.lastBlockedReason, 'audience-not-owner-only');

  // 4. Audience verdict unavailable (throws, or no verdict object) → skip.
  world.hostPolicy.audienceVerdict = () => { throw new Error('audience service down'); };
  world.turnId = 'turn-fm04-unavailable';
  const unavailable = await call(1);
  assert.equal(unavailable.messages.length, 1, 'a thrown verdict must skip automatic injection');
  stats = bridge.__debug().stats;
  assert.equal(stats.audienceUnavailable, 1);
  assert.equal(stats.lastBlockedReason, 'audience-unavailable');
  world.hostPolicy.audienceVerdict = () => null;
  world.turnId = 'turn-fm04-null-verdict';
  const nullVerdict = await call(1);
  assert.equal(nullVerdict.messages.length, 1, 'a missing verdict object must skip injection');
  assert.equal(bridge.__debug().stats.audienceBlocked, 2);
});

test('FM-04: without a host policy the automatic bridge never injects (fail closed)', async (t) => {
  const { world, bridge } = makeWorld(t, { omitHostPolicy: true });
  world.handle.bindSession(SESSION, { channelId: OWNER_DESK });
  const handler = world.hooks.get('agent/pre-step')[0];
  const decision = decisionWithHuman();
  const out = await handler(
    { agent: { session: { header: { id: SESSION } } }, step: 1 },
    async () => decision,
  );
  assert.equal(out.messages.length, 1);
  assert.equal(out.messages[0].id, 'human-1');
  assert.equal(world.beforeCalls.length, 1, 'beforeMemoryStep still runs without a host policy');
  const stats = bridge.__debug().stats;
  assert.equal(stats.injectionBlocked, 1);
  assert.equal(stats.hostPolicyMissing, 1);
  assert.equal(stats.lastBlockedReason, 'host-policy-missing');
});

test('FM-04: an explicit prefetch=false wins over the default fish policy; a missing audience verdict never injects', async (t) => {
  // This is the plugin-index composition shape: explicit top-level
  // prefetchEnabled=false + a default fish policy providing prefetch=true and
  // a valid ownerOnly verdict. The explicit false must still block injection.
  const explicitOff = makeWorld(t, {
    bridgeOptions: {
      prefetchEnabled: false,
      hostPolicy: {
        prefetchEnabled: true,
        audienceVerdict: () => ({ ownerOnly: true }),
      },
    },
  });
  explicitOff.world.handle.bindSession(SESSION, { channelId: OWNER_DESK });
  explicitOff.seedRecord();
  const offOut = await explicitOff.world.hooks.get('agent/pre-step')[0](
    { agent: { session: { header: { id: SESSION } } }, step: 1 },
    async () => decisionWithHuman(),
  );
  assert.equal(offOut.messages.length, 1, 'explicit prefetch=false must not be overridden by default fish prefetch');
  const offStats = explicitOff.bridge.__debug().stats;
  assert.equal(offStats.prefetchBlocked, 1);
  assert.equal(offStats.lastBlockedReason, 'prefetch-off');

  // A host prefetch switch without any audience verdict also fails closed.
  const noVerdict = makeWorld(t, {
    bridgeOptions: { hostPolicy: { prefetchEnabled: true } },
  });
  noVerdict.world.handle.bindSession(SESSION, { channelId: OWNER_DESK });
  noVerdict.seedRecord();
  const noVerdictOut = await noVerdict.world.hooks.get('agent/pre-step')[0](
    { agent: { session: { header: { id: SESSION } } }, step: 1 },
    async () => decisionWithHuman(),
  );
  assert.equal(noVerdictOut.messages.length, 1, 'missing audience verdict must skip automatic injection');
  const verdictStats = noVerdict.bridge.__debug().stats;
  assert.equal(verdictStats.audienceUnavailable, 1);
  assert.equal(verdictStats.lastBlockedReason, 'audience-unavailable');
});
