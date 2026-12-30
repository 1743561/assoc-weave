import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { createFishMemoryProvider } from '../src/provider/fish-memory-provider.mjs';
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

function makeWorld(t) {
  const clock = { now: T0 };
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => clock.now });
  t.after(() => repo.close());
  const provider = createFishMemoryProvider({ repository: repo, now: () => clock.now });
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
    list: () => [{ id: 'fish-memory-m1' }],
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

  const bridge = installHostBridge(ctx, provider);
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
  assert.equal(world.tools.has('fishcurio_touch'), true, 'tool must be registered');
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
  assert.equal(injected.source.kind, 'plugin:dsh-fish-memory');
  assert.equal(injected.source.form, 'memory-projection');
  assert.equal(injected.source.turnId, 'turn-1');
  assert.equal(injected.source.provider, 'fish-memory-m1');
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

test('host bridge: fishcurio_touch tool forwards sessionId/context and works via handle.internal', async (t) => {
  const { repo, world, bridge, seedRecord } = makeWorld(t);
  world.handle.bindSession(SESSION, { channelId: OWNER_DESK });
  const recordId = seedRecord();
  const tool = world.tools.get('fishcurio_touch');
  assert.equal(tool.name, 'fishcurio_touch');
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
    { role: 'user', source: { kind: 'plugin:dsh-fish-memory' }, content: [{ type: 'text', text: 'memory projection' }] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '最新的人类消息' }, { type: 'image' }] },
  ];
  assert.equal(latestHumanText(messages), '最新的人类消息');
  assert.equal(latestHumanText([]), '');
  assert.equal(latestHumanText('not-an-array'), '');
});
