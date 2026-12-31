import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CAPABILITIES_SNAPSHOT,
  HANDLE_METHODS,
  TRANSFER_METHODS,
} from '../src/contract/contract-shape.mjs';
import { createFakeAssociativeMemoryService } from '../src/contract/fake-associative-memory-service.mjs';
import { loadAssociativeMemoryContract } from '../src/contract/fish-contract-loader.mjs';
import {
  createAssociativeMemoryProvider,
  ASSOCIATIVE_MEMORY_M1_MANIFEST,
  PROVIDER_ID,
} from '../src/provider/associative-memory-provider.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';

const loaded = await loadAssociativeMemoryContract();
const allowMissingContract = process.env.M0_ALLOW_MISSING_CONTRACT === '1';
const contractTest = (name, fn) => {
  if (loaded) return test(name, fn);
  if (allowMissingContract) return test(name, { skip: 'real fish contract missing (M0_ALLOW_MISSING_CONTRACT=1)' }, fn);
  return test(name, () => {
    assert.fail('M0 contract gate: real fish memory contract module is missing');
  });
};

const NOW = '2026-12-27T04:00:00.000Z';
const REVIEW_AT = '2027-01-26T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';

const HER_WORDS = '渡鸦真的记得住人脸吗？我想知道能记多久。';
const WHY_INTERESTING = '我想知道渡鸦能记多久';
const WHY_NOW = '这一轮她自己问起';
const GAP = { known: ['渡鸦会认人'], missing: '能记多久', guesses: ['也许几个月'] };
const APPRAISAL_WORDS = '原来能记好几年，不过实验只有 12 只鸟';
const CANDIDATE = { kind: 'semantic', gist: '渡鸦能记住人脸，实验记录持续数年' };

const SESSIONS = [
  { id: 'desk-1', channelId: OWNER_DESK },
  { id: 'group-1', channelId: 'group:g1' },
  { id: 'private-1', channelId: 'private:p1' },
  { id: 'session-1', channelId: 'session:s1' },
  { id: 'owner-other-1', channelId: 'owner:other' },
];

const SAMPLE_PROJECTION = {
  projectionVersion: 1,
  sessionId: 'desk-1',
  turnId: 'turn-1',
  generatedAt: NOW,
  sections: [{ name: 'fish:wake-now', order: 0, text: '这一阵你总回到「潮汐」。' }],
  context: [{ name: 'fish:cue', order: 0, text: '上一轮留下的线索' }],
};

// Tests that do not exercise the M1-05 port inject an inert one explicitly so
// that a recall-service.mjs appearing later cannot change their outcome.
const EMPTY_RECALL_PORT = Object.freeze({
  recall: () => ({ ok: true, hits: [], gaps: [], files: [], errors: [] }),
  read: () => null,
});

function makeProvider(t, options = {}) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  let seq = 0;
  const { recallPort = EMPTY_RECALL_PORT, ...rest } = options;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => NOW,
    newId: (prefix) => `${prefix}_p${++seq}`,
    recallPort,
    ...rest,
  });
  return { db, repo, provider };
}

async function attach(t, provider, options = {}) {
  const service = await createFakeAssociativeMemoryService({
    loaded,
    ownerId: options.ownerId ?? 'm1-owner',
    sessions: options.sessions ?? SESSIONS,
    paused: options.paused ?? false,
  });
  assert.ok(service);
  const unregister = service.registerProvider(provider);
  t.after(() => unregister());
  const handle = service.connect(PROVIDER_ID);
  const descriptor = service.descriptorFor(PROVIDER_ID);
  return { service, handle, descriptor };
}

function confirmEnable(service, descriptor) {
  const request = descriptor.requestConnection({ enabled: true });
  assert.equal(request.ok, true);
  if (request.pending) {
    const confirmed = service.confirmConnectionByOwner(request.requestId);
    assert.equal(confirmed.ok, true);
  }
  assert.equal(descriptor.isEnabled(), true);
  return request;
}

async function ready(t, options = {}) {
  const harness = makeProvider(t, options.providerOptions);
  const attached = await attach(t, harness.provider, options.attach);
  confirmEnable(attached.service, attached.descriptor);
  const bound = attached.handle.bindSession('desk-1', {
    channelId: OWNER_DESK,
    ...(options.bindContext ?? {}),
  });
  assert.equal(bound.ok, true);
  return { ...harness, ...attached, scope: { sessionId: 'desk-1', context: { channelId: OWNER_DESK } } };
}

function seedOneRecord(handle, prefix = 'seed') {
  const scope = { sessionId: 'desk-1', context: { channelId: OWNER_DESK } };
  const opened = handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: `${prefix}-open`,
      herWords: HER_WORDS,
      whyInteresting: WHY_INTERESTING,
      gap: GAP,
      whyNow: WHY_NOW,
    },
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const appraised = handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: {
      opKey: `${prefix}-appraise`,
      questionId: opened.questionId,
      herWords: APPRAISAL_WORDS,
      curious: true,
      decision: 'commit',
      scores: { useful: 0.9, interesting: 0.8 },
      candidate: CANDIDATE,
    },
  });
  assert.equal(appraised.ok, true, JSON.stringify(appraised));
  return { opened, appraised };
}

// ---------------------------------------------------------------------------
// Manifest, descriptor and contract surface
// ---------------------------------------------------------------------------

contractTest('provider: real compatibleProvider accepts the manifest; handle has 11 + transfer 6; registerConsumer is sync', async (t) => {
  const { provider } = makeProvider(t);

  assert.equal(loaded.module.compatibleProvider(provider), true);
  assert.equal(loaded.module.providerId(provider.manifest), PROVIDER_ID);
  assert.equal(provider.manifest.protocol, loaded.module.MEMORY_PROTOCOL);
  assert.equal(provider.manifest.version, 1);
  assert.equal(provider.manifest.backend, PROVIDER_ID);
  assert.deepEqual([...provider.manifest.capabilities], [...CAPABILITIES_SNAPSHOT]);
  assert.deepEqual([...provider.manifest.capabilities], [...loaded.module.MEMORY_CAPABILITIES]);
  assert.deepEqual(provider.manifest.tools, ['assocmem_touch']);
  assert.equal(provider.manifest, ASSOCIATIVE_MEMORY_M1_MANIFEST);

  const service = await createFakeAssociativeMemoryService({ loaded, ownerId: 'm1-owner', sessions: SESSIONS });
  const unregister = service.registerProvider(provider);
  t.after(() => unregister());
  assert.deepEqual(service.list().map((row) => row.id), [PROVIDER_ID]);
  assert.equal(service.list()[0].compatible, true);

  const handle = service.connect(PROVIDER_ID);
  const functions = Object.keys(handle).filter((key) => typeof handle[key] === 'function').sort();
  assert.deepEqual(functions, [...HANDLE_METHODS].sort());
  for (const name of HANDLE_METHODS) assert.equal(typeof handle[name], 'function', name);
  assert.deepEqual(Object.keys(handle.transfer).sort(), [...TRANSFER_METHODS].sort());
  for (const name of TRANSFER_METHODS) assert.equal(typeof handle.transfer[name], 'function', name);

  // registerConsumer itself returns the handle synchronously (not a Promise).
  const descriptor = service.descriptorFor(PROVIDER_ID);
  const second = provider.registerConsumer(descriptor);
  assert.equal(typeof second.then, 'undefined');
  assert.equal(typeof second.status, 'function');
  assert.notEqual(second, handle);
  second.dispose();
});

contractTest('provider: descriptor validation requires every contract key and the 1.3.5 protocol', async (t) => {
  const { provider } = makeProvider(t);
  const { descriptor } = await attach(t, provider);

  const missingFunction = { ...descriptor };
  delete missingFunction.acceptHuman;
  assert.throws(() => provider.registerConsumer(missingFunction), /acceptHuman/);

  const missingData = { ...descriptor };
  delete missingData.label;
  assert.throws(() => provider.registerConsumer(missingData), /label/);

  assert.throws(() => provider.registerConsumer(null), /descriptor must be an object/);
  assert.throws(() => provider.registerConsumer({}), /missing required fields/);
  assert.throws(() => provider.registerConsumer({ ...descriptor, protocol: 'other' }), /protocol/);
  assert.throws(() => provider.registerConsumer({ ...descriptor, versionRange: 2 }), /versionRange/);
  assert.throws(() => provider.registerConsumer({ ...descriptor, id: 'not-fish' }), /id/);
  assert.throws(() => provider.registerConsumer({ ...descriptor, ownerId: '' }), /ownerId/);
  assert.throws(() => provider.registerConsumer({ ...descriptor, requires: null }), /requires/);
});

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

contractTest('provider: status is synchronous and follows owner confirmation, pause and dispose', async (t) => {
  const { provider } = makeProvider(t);
  const { service, handle, descriptor } = await attach(t, provider);

  const before = handle.status();
  assert.equal(typeof before.then, 'undefined');
  assert.equal(before.connected, false);
  assert.deepEqual(Object.keys(before), ['connected']);
  assert.equal(service.list()[0].connected, false);

  descriptor.requestConnection({ enabled: true });
  assert.equal(handle.status().connected, false, 'a pending request does not connect');
  const request = descriptor.requestConnection({ enabled: true });
  assert.equal(service.confirmConnectionByOwner(request.requestId).ok, true);
  assert.equal(handle.status().connected, true);
  assert.equal(service.list()[0].connected, true);

  service.setPaused(true);
  assert.equal(handle.status().connected, false);
  service.setPaused(false);
  assert.equal(handle.status().connected, true);

  handle.dispose();
  assert.equal(handle.status().connected, false);
  assert.equal(service.list()[0].connected, false);
});

contractTest('provider: a descriptor throw while reading status becomes lastError, never a throw', async (t) => {
  const { provider } = makeProvider(t);
  const { handle, descriptor } = await attach(t, provider);
  const originalIsEnabled = descriptor.isEnabled;
  descriptor.isEnabled = () => {
    throw new Error('descriptor enabled exploded');
  };
  const status = handle.status();
  assert.equal(typeof status.then, 'undefined');
  assert.equal(status.connected, false);
  assert.match(status.lastError, /status: descriptor enabled exploded/);
  descriptor.isEnabled = originalIsEnabled;
});

// ---------------------------------------------------------------------------
// Session Gate through the handle
// ---------------------------------------------------------------------------

contractTest('provider: owner:desk binds; group/private/session/other-owner fail closed; ledger beats spoofed context', async (t) => {
  const { provider, repo } = makeProvider(t);
  const { service, handle, descriptor } = await attach(t, provider);
  confirmEnable(service, descriptor);

  const owner = handle.bindSession('desk-1', { channelId: OWNER_DESK, projection: SAMPLE_PROJECTION });
  assert.equal(owner.ok, true);
  assert.equal(owner.bound, true);
  assert.equal(typeof owner.then, 'function');
  const awaited = await handle.bindSession('desk-1', { channelId: OWNER_DESK, projection: SAMPLE_PROJECTION });
  assert.equal(awaited.ok, true);
  assert.equal(await handle.bindSession('desk-1', { channelId: OWNER_DESK }).then((value) => value.ok), true);

  for (const row of SESSIONS.slice(1)) {
    const res = handle.bindSession(row.id, { channelId: row.channelId });
    assert.equal(res.ok, false, row.id);
    assert.equal(res.code, 'NOT_OWNER', row.id);
    const denied = handle.recall({ sessionId: row.id, context: { channelId: row.channelId }, query: 'q', topK: 5 });
    assert.equal(denied.ok, false);
    assert.deepEqual(denied.errors, ['NOT_OWNER']);
    assert.deepEqual(denied.hits, []);
    assert.equal(handle.read({ sessionId: row.id, context: { channelId: row.channelId }, id: 'x' }), null);
  }

  // A spoofed context cannot turn a non-owner session into an owner:desk one.
  const spoof = handle.bindSession('group-1', { channelId: OWNER_DESK });
  assert.equal(spoof.ok, false);
  assert.equal(spoof.reason, 'ledger-channel-not-owner-desk');
  const spoofWrite = handle.write({
    sessionId: 'group-1',
    context: { channelId: OWNER_DESK, cwd: 'D:/owner-desk', preset: 'owner-desk' },
    action: 'open_question',
    request: {
      opKey: 'spoof-open',
      herWords: HER_WORDS,
      whyInteresting: WHY_INTERESTING,
      gap: GAP,
      whyNow: WHY_NOW,
    },
  });
  assert.equal(spoofWrite.ok, false);
  assert.equal(spoofWrite.code, 'NOT_OWNER');
  assert.equal(repo.findQuestions({}).length, 0);

  // cwd/preset cannot stand in for the ledger channel.
  const noChannel = handle.bindSession('desk-1', { cwd: 'D:/owner-desk', preset: 'desk' });
  assert.equal(noChannel.ok, false);
  assert.equal(noChannel.reason, 'channel-not-owner-desk');
  assert.equal(handle.recall({ sessionId: 'desk-1', context: { channelId: OWNER_DESK }, query: 'q', topK: 5 }).ok, false);
  assert.equal(handle.bindSession('desk-1', { channelId: OWNER_DESK }).ok, true);
  assert.equal(handle.bindSession('no-such-session', { channelId: OWNER_DESK, cwd: 'D:/owner-desk', preset: 'desk' }).ok, false);

  assert.deepEqual(handle.__debug().gate.bound.map((row) => row.sessionId), ['desk-1']);
  assert.equal(handle.recall({ sessionId: 'desk-1', context: { channelId: OWNER_DESK }, query: 'q', topK: 5 }).ok, true);
});

contractTest('provider: bind without projection works; projection is optional; release/dispose make every session call NOT_OWNER', async (t) => {
  const { provider, repo } = makeProvider(t);
  const { service, handle, descriptor } = await attach(t, provider);
  confirmEnable(service, descriptor);
  const scope = { sessionId: 'desk-1', context: { channelId: OWNER_DESK } };

  assert.equal(handle.bindSession('desk-1', { channelId: OWNER_DESK }).ok, true);
  let gate = handle.__debug().gate;
  assert.equal(gate.bound[0].hasProjection, false);
  assert.equal(gate.bound[0].projection, null);
  assert.equal(handle.recall({ ...scope, query: 'q', topK: 5 }).ok, true);

  const rebound = await handle.bindSession('desk-1', {
    channelId: OWNER_DESK,
    projection: SAMPLE_PROJECTION,
    speakerId: 'speaker-7',
  });
  assert.equal(rebound.ok, true);
  gate = handle.__debug().gate;
  assert.equal(gate.bound[0].hasProjection, true);
  assert.deepEqual(gate.bound[0].projection, SAMPLE_PROJECTION);
  assert.equal(gate.bound[0].speakerId, 'speaker-7');

  assert.deepEqual(handle.releaseSession('desk-1'), { released: true });
  assert.equal(handle.releaseSession('desk-1').released, false);
  const deniedRecall = handle.recall({ ...scope, query: 'q', topK: 5 });
  assert.equal(deniedRecall.ok, false);
  assert.deepEqual(deniedRecall.errors, ['NOT_OWNER']);
  assert.deepEqual(deniedRecall.hits, []);
  assert.equal(handle.read({ ...scope, id: 'x' }), null);
  for (const method of ['write', 'update', 'consolidate']) {
    const res = handle[method]({ ...scope });
    assert.equal(res.ok, false, method);
    assert.equal(res.code, 'NOT_OWNER', method);
  }
  // FM-03/BH1: project()/ingest() must THROW on a denied gate; fish's replay
  // ignores the return value and would otherwise advance its cursor.
  for (const method of ['project', 'ingest']) {
    assert.throws(
      () => handle[method]({ ...scope }),
      (error) => error?.code === 'NOT_OWNER' && error?.retry === true,
      method,
    );
  }

  assert.equal(handle.bindSession('desk-1', { channelId: OWNER_DESK }).ok, true);
  assert.equal(handle.recall({ ...scope, query: 'q', topK: 5 }).ok, true);

  handle.dispose();
  assert.equal(handle.status().connected, false);
  assert.deepEqual(handle.__debug().gate.bound, []);
  const afterDisposeBind = handle.bindSession('desk-1', { channelId: OWNER_DESK });
  assert.equal(afterDisposeBind.ok, false);
  assert.equal(afterDisposeBind.reason, 'disposed');
  const afterDisposeRecall = handle.recall({ ...scope, query: 'q', topK: 5 });
  assert.equal(afterDisposeRecall.ok, false);
  assert.deepEqual(afterDisposeRecall.errors, ['NOT_OWNER']);
  assert.equal(handle.read({ ...scope, id: 'x' }), null);
  for (const method of ['write', 'update', 'consolidate']) {
    assert.equal(handle[method]({ ...scope }).code, 'NOT_OWNER', method);
  }
  for (const method of ['project', 'ingest']) {
    assert.throws(
      () => handle[method]({ ...scope }),
      (error) => error?.code === 'NOT_OWNER' && error?.retry === true,
      method,
    );
  }
  handle.dispose();
  assert.equal(handle.__debug().disposeCount, 1);
  assert.equal(repo.findQuestions({}).length, 0);
});

contractTest('provider: disabled or unbound gates deny before the write service and before the recall port', async (t) => {
  const calls = [];
  const port = {
    recall: (request) => {
      calls.push(request);
      return { hits: [], gaps: [], files: [], errors: [] };
    },
    read: () => null,
  };
  const { provider, repo } = makeProvider(t, { recallPort: port });
  const { service, handle, descriptor } = await attach(t, provider);
  const scope = { sessionId: 'desk-1', context: { channelId: OWNER_DESK } };
  const writeArgs = {
    ...scope,
    action: 'open_question',
    request: {
      opKey: 'disabled-open',
      herWords: HER_WORDS,
      whyInteresting: WHY_INTERESTING,
      gap: GAP,
      whyNow: WHY_NOW,
    },
  };

  assert.equal(handle.recall({ ...scope, query: 'q', topK: 5 }).ok, false);
  assert.equal(calls.length, 0);
  assert.equal(handle.write(writeArgs).code, 'NOT_OWNER');
  assert.equal(repo.findQuestions({}).length, 0);

  // Binding before the owner confirms is allowed (stub parity); access still denied.
  assert.equal(handle.bindSession('desk-1', { channelId: OWNER_DESK }).ok, true);
  assert.equal(handle.status().connected, false);
  assert.equal(handle.recall({ ...scope, query: 'q', topK: 5 }).ok, false);
  assert.equal(calls.length, 0);
  assert.equal(handle.write(writeArgs).code, 'NOT_OWNER');
  assert.equal(repo.findQuestions({}).length, 0);

  confirmEnable(service, descriptor);
  assert.equal(handle.recall({ ...scope, query: 'q', topK: 5 }).ok, true);
  assert.equal(calls.length, 1);
  assert.equal(handle.write(writeArgs).ok, true);
});

// ---------------------------------------------------------------------------
// write -> write-service -> real Repository
// ---------------------------------------------------------------------------

contractTest('provider: handle.write routes open_question -> dedupe -> appraise_and_commit -> replay -> anchor into the real Repository', async (t) => {
  const { provider, repo } = makeProvider(t);
  const { service, handle, descriptor } = await attach(t, provider);
  confirmEnable(service, descriptor);
  handle.bindSession('desk-1', { channelId: OWNER_DESK });
  const scope = { sessionId: 'desk-1', context: { channelId: OWNER_DESK } };

  const opened = handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: 'prov-open-1',
      herWords: HER_WORDS,
      whyInteresting: WHY_INTERESTING,
      gap: GAP,
      whyNow: WHY_NOW,
    },
  });
  assert.equal(opened.ok, true);
  assert.equal(opened.deduped, false);
  assert.equal(opened.question.herWords, HER_WORDS);
  assert.equal(opened.question.gap.missing, '能记多久');
  assert.equal(opened.question.whyNow, WHY_NOW);
  assert.equal(opened.interest.herWords, HER_WORDS);
  assert.equal(repo.findQuestions({}).length, 1);
  assert.equal(repo.findInterests({}).length, 1);
  assert.equal(repo.getQuestion(opened.questionId).state, 'open');
  assert.equal(repo.getInterest(opened.interestId).state, 'open');

  const deduped = handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: 'prov-open-2',
      herWords: HER_WORDS,
      whyInteresting: WHY_INTERESTING,
      gap: GAP,
      whyNow: '同一个兴趣，另一句 whyNow',
    },
  });
  assert.equal(deduped.ok, true);
  assert.equal(deduped.deduped, true);
  assert.equal(deduped.question.id, opened.question.id);
  assert.equal(deduped.interest.id, opened.interest.id);
  assert.equal(repo.findQuestions({}).length, 1);

  // M1-03 open_question validations: herWords, gap.missing, whyNow.
  const noWords = handle.write({
    ...scope,
    action: 'open_question',
    request: { opKey: 'prov-bad-1', herWords: '   ', gap: GAP, whyNow: WHY_NOW },
  });
  assert.equal(noWords.ok, false);
  assert.equal(noWords.code, 'NO_HER_WORDS');
  const noGap = handle.write({
    ...scope,
    action: 'open_question',
    request: { opKey: 'prov-bad-2', herWords: HER_WORDS, whyNow: WHY_NOW },
  });
  assert.equal(noGap.ok, false);
  assert.equal(noGap.code, 'INVALID');
  const blankGap = handle.write({
    ...scope,
    action: 'open_question',
    request: { opKey: 'prov-bad-3', herWords: HER_WORDS, gap: { missing: '   ' }, whyNow: WHY_NOW },
  });
  assert.equal(blankGap.ok, false);
  assert.equal(blankGap.code, 'INVALID');
  const noWhyNow = handle.write({
    ...scope,
    action: 'open_question',
    request: { opKey: 'prov-bad-4', herWords: HER_WORDS, gap: GAP },
  });
  assert.equal(noWhyNow.ok, false);
  assert.equal(noWhyNow.code, 'INVALID');
  assert.equal(repo.findQuestions({}).length, 1);

  const appraiseRequest = {
    opKey: 'prov-app-1',
    questionId: opened.questionId,
    herWords: APPRAISAL_WORDS,
    curious: true,
    decision: 'commit',
    scores: { useful: 0.9, interesting: 0.8 },
    candidate: CANDIDATE,
  };
  const appraised = handle.write({ ...scope, action: 'appraise_and_commit', request: appraiseRequest });
  assert.equal(appraised.ok, true);
  assert.equal(appraised.entry, 'curiosity');
  assert.equal(appraised.record.gist, CANDIDATE.gist);
  assert.equal(appraised.record.entry, 'curiosity');
  assert.equal(appraised.record.state, 'provisional');
  assert.equal(appraised.record.confidence, 0.3);
  assert.equal(appraised.record.fromQuestionId, opened.questionId);
  assert.equal(appraised.appraisal.recordId, appraised.recordId);
  assert.equal(repo.findAppraisals({}).length, 1);
  assert.equal(repo.findRecords({}).length, 1);
  assert.equal(repo.getRecord(appraised.recordId).gist, CANDIDATE.gist);

  const replay = handle.write({ ...scope, action: 'appraise_and_commit', request: appraiseRequest });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.recordId, appraised.recordId);
  assert.equal(replay.appraisalId, appraised.appraisalId);
  assert.equal(repo.findRecords({}).length, 1);
  assert.equal(repo.findAppraisals({}).length, 1);

  const anchor = handle.write({
    ...scope,
    action: 'record_anchor',
    request: {
      opKey: 'prov-anchor-1',
      anchorKind: 'preference',
      gist: '别用太多术语',
      anchorSourceRef: 'owner-msg-prov-1',
      ownerConfirmed: true,
      reviewAt: REVIEW_AT,
      pinned: true,
    },
  });
  assert.equal(anchor.ok, true);
  assert.equal(anchor.entry, 'anchor');
  const anchorRow = repo.getRecord(anchor.recordId);
  assert.equal(anchorRow.entry, 'anchor');
  assert.equal(anchorRow.anchorKind, 'preference');
  assert.equal(anchorRow.ownerConfirmed, true);
  assert.equal(repo.findAppraisals({}).length, 1);
  assert.equal(repo.findRecords({}).length, 2);

  // internal name for M1-03 open_question (non-contract convenience) is gated too.
  const viaInternal = handle.internal.open_question({
    ...scope,
    opKey: 'prov-open-3',
    herWords: '另一件她想知道的事',
    whyInteresting: '另一个兴趣',
    gap: { missing: '为什么' },
    whyNow: '这一轮',
  });
  assert.equal(viaInternal.ok, true);
  assert.equal(repo.findQuestions({}).length, 2);

  const unknownAction = handle.write({ ...scope, action: 'no_such_action', request: { opKey: 'x' } });
  assert.equal(unknownAction.ok, false);
  assert.equal(unknownAction.code, 'INVALID');
  const noOpKey = handle.write({
    ...scope,
    action: 'open_question',
    request: { herWords: HER_WORDS, gap: GAP, whyNow: WHY_NOW },
  });
  assert.equal(noOpKey.ok, false);
  assert.equal(noOpKey.code, 'INVALID');
});

// ---------------------------------------------------------------------------
// recall / read port shape
// ---------------------------------------------------------------------------

contractTest('provider: recall/read gate first, then pass topK, channelId and projection to the recall port', async (t) => {
  const calls = [];
  const port = {
    recall(request) {
      calls.push({ method: 'recall', request });
      return {
        ok: true,
        hits: [{ record: { id: 'rec-1' }, matchedWhy: 'match' }],
        gaps: ['gap'],
        files: [{ id: 'rec-1', content: 'body', description: 'title' }],
        errors: [],
      };
    },
    read(request) {
      calls.push({ method: 'read', request });
      return { ref: { id: request.id }, body: 'body', title: 'title' };
    },
  };
  const { provider } = makeProvider(t, { recallPort: port });
  const { service, handle, descriptor } = await attach(t, provider);
  confirmEnable(service, descriptor);
  handle.bindSession('desk-1', { channelId: OWNER_DESK, projection: SAMPLE_PROJECTION });

  const result = handle.recall({
    sessionId: 'desk-1',
    context: { channelId: OWNER_DESK },
    query: '潮汐',
    topK: 8,
  });
  assert.equal(result.ok, true);
  assert.equal(result.hits[0].record.id, 'rec-1');
  assert.equal(result.hits[0].matchedWhy, 'match');
  assert.deepEqual(result.gaps, ['gap']);
  assert.equal(result.files[0].id, 'rec-1');
  assert.deepEqual(result.errors, []);
  let request = calls.at(-1).request;
  assert.equal(calls.at(-1).method, 'recall');
  assert.equal(request.topK, 8);
  assert.equal(request.channelId, 'owner:desk');
  assert.equal(request.sessionId, 'desk-1');
  assert.equal(request.query, '潮汐');
  assert.deepEqual(request.projection, SAMPLE_PROJECTION);
  assert.equal(request.binding.hasProjection, true);

  handle.recall({ sessionId: 'desk-1', context: { channelId: OWNER_DESK }, query: 'q' });
  assert.equal(calls.at(-1).request.topK, 5);
  handle.recall({ sessionId: 'desk-1', context: { channelId: OWNER_DESK }, query: 'q', topK: -1 });
  assert.equal(calls.at(-1).request.topK, 5);

  const file = handle.read({ sessionId: 'desk-1', context: { channelId: OWNER_DESK }, id: 'rec-1' });
  assert.deepEqual(file, { ref: { id: 'rec-1' }, body: 'body', title: 'title' });
  assert.equal(calls.at(-1).method, 'read');
  assert.equal(calls.at(-1).request.id, 'rec-1');
  assert.equal(calls.at(-1).request.channelId, 'owner:desk');

  const callsBefore = calls.length;
  assert.equal(handle.read({ sessionId: 'desk-1', context: { channelId: OWNER_DESK }, id: '' }), null);
  assert.equal(calls.length, callsBefore);

  handle.releaseSession('desk-1');
  assert.deepEqual(handle.recall({ sessionId: 'desk-1', context: { channelId: OWNER_DESK }, query: 'q' }).errors, ['NOT_OWNER']);
  assert.equal(handle.read({ sessionId: 'desk-1', context: { channelId: OWNER_DESK }, id: 'rec-1' }), null);
  assert.equal(calls.length, callsBefore);

  // Port failures degrade to empty / null and never throw.
  handle.bindSession('desk-1', { channelId: OWNER_DESK });
  port.recall = () => {
    throw new Error('port recall exploded');
  };
  const failed = handle.recall({ sessionId: 'desk-1', context: { channelId: OWNER_DESK }, query: 'q' });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.hits, []);
  assert.deepEqual(failed.errors, ['UNAVAILABLE']);
  assert.match(handle.status().lastError, /recall: port recall exploded/);
  port.read = () => {
    throw new Error('port read exploded');
  };
  assert.equal(handle.read({ sessionId: 'desk-1', context: { channelId: OWNER_DESK }, id: 'rec-1' }), null);
  assert.match(handle.status().lastError, /read: port read exploded/);
});

contractTest('provider: an async recall port resolves through the same normalized shape', async (t) => {
  const { provider } = makeProvider(t, {
    recallPort: {
      recall: async () => ({ hits: [{ record: { id: 'async-rec' } }] }),
      read: async () => null,
    },
  });
  const { service, handle, descriptor } = await attach(t, provider);
  confirmEnable(service, descriptor);
  handle.bindSession('desk-1', { channelId: OWNER_DESK });
  const pending = handle.recall({ sessionId: 'desk-1', context: { channelId: OWNER_DESK }, query: 'q' });
  assert.equal(typeof pending.then, 'function');
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.hits[0].record.id, 'async-rec');
  assert.deepEqual(result.gaps, []);
  assert.deepEqual(result.files, []);
  assert.deepEqual(result.errors, []);
  assert.equal(await handle.read({ sessionId: 'desk-1', context: { channelId: OWNER_DESK }, id: 'x' }), null);
});

contractTest('provider: 50 recalls leave lastTouchedAt, touchCount, curiosityState and touch rows unchanged', async (t) => {
  // recallPort:null => lazy-discover the real M1-05 recall service instead of
  // the inert EMPTY_RECALL_PORT; the query must hit the seeded record.
  const { repo, db, handle } = await ready(t, { providerOptions: { recallPort: null } });
  const { appraised } = seedOneRecord(handle, 'fifty');
  const recordId = appraised.recordId;
  const before = repo.getRecord(recordId);
  assert.equal(before.touchCount, 0);
  assert.equal(before.curiosityState, 'fresh');
  assert.equal(repo.findTouches({}).length, 0);
  const auditsBefore = repo.findAudits({}).length;
  const scope = { sessionId: 'desk-1', context: { channelId: OWNER_DESK } };

  for (let i = 0; i < 50; i += 1) {
    const recalled = await handle.recall({ ...scope, query: '渡鸦', topK: 5 });
    assert.equal(recalled.ok, true);
    assert.ok(recalled.hits.length >= 1, 'the 50-call loop must really recall the seeded 渡鸦 record');
    assert.ok(recalled.hits.some((hit) => hit.record.id === recordId));
  }

  const after = repo.getRecord(recordId);
  assert.deepEqual(after, before);
  assert.equal(after.lastTouchedAt, before.lastTouchedAt);
  assert.equal(after.touchCount, 0);
  assert.equal(after.curiosityState, 'fresh');
  assert.equal(repo.findTouches({}).length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM am_touch').get().c, 0);
  assert.equal(repo.findAudits({}).length, auditsBefore);
  assert.equal(repo.findRecords({}).length, 1);
});

contractTest('provider: transfer six methods are wired through the owner-confirmed boundary (not a stub)', async (t) => {
  const { provider } = makeProvider(t);
  const { handle } = await attach(t, provider);
  assert.deepEqual(Object.keys(handle.transfer).sort(), [...TRANSFER_METHODS].sort());
  for (const name of TRANSFER_METHODS) assert.equal(typeof handle.transfer[name], 'function', name);
  // No owner:desk session context and no owner-confirmed pending transfer
  // receipt: the frozen boundary refuses before any snapshot work. The fish
  // contract surface throws (fish's transfer coordinator ignores ok:false).
  assert.throws(() => handle.transfer.freeze(), (error) => error.code === 'NOT_OWNER');
  const status = handle.internal.transfer.status({});
  assert.equal(status.ok, false);
  assert.equal(status.code, 'NOT_OWNER');
  assert.equal(status.phase, undefined);
  assert.equal(status.journal, undefined);
});

contractTest('provider: close disposes active handles and leaves a caller-owned Repository open', async (t) => {
  const { provider, repo, handle, descriptor } = await ready(t, {});
  provider.close();
  assert.equal(handle.status().connected, false);
  assert.equal(repo.isOpen, true);
  assert.equal(provider.__debug().closed, true);
  assert.throws(() => provider.registerConsumer(descriptor), /closed/);
  provider.close();
});

contractTest('provider: databasePath opens its own Repository and provider.close closes it', async (t) => {
  let seq = 0;
  const provider = createAssociativeMemoryProvider({
    databasePath: ':memory:',
    now: () => NOW,
    newId: (prefix) => `${prefix}_d${++seq}`,
    recallPort: EMPTY_RECALL_PORT,
  });
  t.after(() => provider.close());
  assert.equal(provider.__debug().ownsRepository, true);
  assert.equal(provider.__debug().repositoryOpen, true);
  const { service, handle, descriptor } = await attach(t, provider);
  confirmEnable(service, descriptor);
  handle.bindSession('desk-1', { channelId: OWNER_DESK });
  const opened = handle.write({
    sessionId: 'desk-1',
    context: { channelId: OWNER_DESK },
    action: 'open_question',
    request: {
      opKey: 'dbpath-open',
      herWords: HER_WORDS,
      whyInteresting: WHY_INTERESTING,
      gap: GAP,
      whyNow: WHY_NOW,
    },
  });
  assert.equal(opened.ok, true);
  provider.close();
  assert.equal(handle.status().connected, false);
  assert.equal(provider.__debug().repositoryOpen, false);
});
