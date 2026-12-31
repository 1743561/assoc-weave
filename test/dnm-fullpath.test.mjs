/**
 * M15-07 — DoNotMention full-read-path acceptance.
 *
 * Real Repository over a temporary (in-memory) SQLite DB, real provider /
 * handle / recall service / projection runtime / association service / indexer.
 * Everything is driven through the M1-06 add/revoke entry where possible.
 *
 * Covered: recall hits/files/gaps/questions, read by id, Context Projection
 * (including raw hits, questions and callbacks), association candidates
 * (incl. replay + turn-scope state), index/search, scope (session/channel),
 * source (owner/her/safety), expiry, revoke, and "filter only, never delete".
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { createProjectionRuntime } from '../src/provider/projection-runtime.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { createProjection, createTurnState } from '../src/services/projection.mjs';
import { createRecallService } from '../src/services/recall-service.mjs';
import { createCleanupService } from '../src/services/cleanup-service.mjs';
import {
  activeDoNotMentions,
  makeDoNotMentionMatcher,
  scopeApplies,
} from '../src/services/dnm.mjs';

const NOW = '2026-12-27T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSION = 'desk-dnm';
const OTHER_SESSION = 'desk-dnm-other';

const RAVEN = '渡鸦能记住人脸，实验记录持续数年';
const RAVEN_WORDS = '渡鸦真的记得住人脸吗';
const BEE = '蜜蜂能认路，还会跳八字舞';

let seq = 0;

function recordRow(overrides = {}) {
  seq += 1;
  return {
    id: `rec_dnm_${seq}`,
    kind: 'semantic',
    entry: 'curiosity',
    domain: 'world',
    gist: RAVEN,
    herWords: RAVEN_WORDS,
    confidence: 0.5,
    importance: 0.5,
    storageStrength: 0.5,
    retrievalStrength: 1.0,
    state: 'provisional',
    validFrom: '2026-12-01T00:00:00.000Z',
    scope: OWNER_DESK,
    curiosityState: 'fresh',
    lastTouchedAt: NOW,
    touchCount: 0,
    touchKinds: [],
    policyVersion: 'test',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function addRecord(repo, overrides = {}) {
  return repo.insertRecord(recordRow(overrides));
}

function addInterest(repo, overrides = {}) {
  seq += 1;
  return repo.insertInterest({
    id: `int_dnm_${seq}`,
    herWords: '渡鸦能记多久',
    whyInteresting: '想知道渡鸦的记忆',
    fromEventIds: [],
    state: 'open',
    seenAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  });
}

function addQuestion(repo, overrides = {}) {
  const interest = overrides.interestId ? repo.getInterest(overrides.interestId) : addInterest(repo);
  seq += 1;
  return repo.insertQuestion({
    id: overrides.id ?? `q_dnm_${seq}`,
    interestId: interest.id,
    text: '渡鸦能记多久',
    herWords: '渡鸦能记多久',
    gap: { known: ['渡鸦会认人'], missing: '渡鸦的记忆能维持多久', guesses: [] },
    whyNow: '这一轮她自己问起',
    origin: 'conversation',
    state: 'open',
    askCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  });
}

function addEdge(repo, id, fromRecordId, toRecordId) {
  return repo.insertAssociationEdge({
    id,
    fromRecordId,
    toRecordId,
    relation: 'thematic',
    why: '她当时说这两条有关系',
    strength: 0.6,
    coActivationCount: 0,
    lastActivatedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function makeDescriptor(sessionIds) {
  const ledger = sessionIds.map((id) => ({ id, context: { channelId: OWNER_DESK } }));
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:dnm-fullpath',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'dnm-fullpath-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => true,
    isPaused: () => false,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => sessionIds.includes(id),
    sessions: () => ledger,
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r-dnm' }),
    transferStatus: () => null,
    sessionContext: () => ({ channelId: OWNER_DESK }),
    beforeMemoryStep: () => ({ channelId: OWNER_DESK }),
    contextForStep: (payload) => ({
      channelId: OWNER_DESK,
      projection: payload?.projection ?? null,
    }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
}

function makeWorld(t, { sessions = [SESSION, OTHER_SESSION], now = NOW } = {}) {
  const clock = { now };
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => clock.now });
  t.after(() => repo.close());
  let idSeq = 0;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => clock.now,
    newId: (prefix) => `${prefix}_dnmfp_${++idSeq}`,
  });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(makeDescriptor(sessions));
  for (const sessionId of sessions) {
    const bound = handle.bindSession(sessionId, { channelId: OWNER_DESK });
    assert.equal(bound.ok, true, `bind ${sessionId}`);
  }
  return { clock, db, repo, provider, handle };
}

function scoped(sessionId = SESSION) {
  return { sessionId, context: { channelId: OWNER_DESK } };
}

let dnmSeq = 0;
function addDnm(handle, overrides = {}, sessionId = SESSION) {
  dnmSeq += 1;
  return handle.internal.control.addDoNotMention({
    ...scoped(sessionId),
    opKey: `dnm-fullpath-add-${dnmSeq}`,
    scope: OWNER_DESK,
    source: 'owner',
    target: { kind: 'term', ref: '渡鸦' },
    ...overrides,
  });
}

function revokeDnm(handle, id, sessionId = SESSION) {
  dnmSeq += 1;
  return handle.internal.control.revokeDoNotMention({
    ...scoped(sessionId),
    opKey: `dnm-fullpath-revoke-${dnmSeq}`,
    id,
  });
}

function rebuildIndex(handle, sessionId = SESSION) {
  return handle.internal.maintenance.rebuildIndex(scoped(sessionId));
}

let probeSeq = 0;

/** Read every path for the raven/bee fixture and return a compact summary. */
async function probeAll(world, tag) {
  const { handle, repo } = world;
  probeSeq += 1;
  const suffix = `${tag}-${probeSeq}`;
  const scopedOwner = scoped();
  const recalled = await handle.recall({
    ...scopedOwner,
    query: '渡鸦 蜜蜂',
    topK: 10,
    questionId: 'q_dnm_raven',
  });
  const readRaven = await handle.read({ ...scopedOwner, id: 'rec_dnm_raven' });
  const readBee = await handle.read({ ...scopedOwner, id: 'rec_dnm_bee' });
  const projected = await handle.internal.projectForStep({
    ...scopedOwner,
    query: '渡鸦',
    projection: { turnId: `t-${suffix}`, sections: [], context: [] },
  });
  const raven = repo.getRecord('rec_dnm_raven');
  const callbackOut = await handle.internal.projectForStep({
    ...scopedOwner,
    query: 'zzzz-unmatched-cue',
    mode: 'companion',
    callbacks: [{ record: raven, matchedWhy: '测试 callback' }],
    projection: { turnId: `t-cb-${suffix}`, sections: [], context: [] },
  });
  // Association runs after a fresh successful projection (beginTurn) so it
  // gets a new turn and cannot be affected by the previous probe's state.
  const associated = await handle.internal.associate({
    ...scopedOwner,
    opKey: `assoc-${suffix}`,
    cue: '渡鸦 人脸',
  });
  const indexed = await handle.internal.index.search({ ...scopedOwner, query: '渡鸦' });
  return { recalled, readRaven, readBee, projected, callbackOut, associated, indexed };
}

test('M15-07: add via M1 control hides read/recall/projection/callback/association/index; revoke restores; data is never deleted', async (t) => {
  const world = makeWorld(t);
  const { handle, repo } = world;
  addRecord(repo, { id: 'rec_dnm_raven' });
  addRecord(repo, { id: 'rec_dnm_bee', gist: BEE, herWords: '蜜蜂怎么回家' });
  addInterest(repo, { id: 'int_dnm_raven' });
  addQuestion(repo, { id: 'q_dnm_raven', interestId: 'int_dnm_raven' });
  addInterest(repo, { id: 'int_dnm_other' });
  addQuestion(repo, { id: 'q_dnm_other', interestId: 'int_dnm_other', text: '渡鸦会不会送礼物', herWords: '渡鸦会不会送礼物' });
  addEdge(repo, 'edge_dnm_1', 'rec_dnm_raven', 'rec_dnm_bee');
  rebuildIndex(handle);

  const before = await probeAll(world, 'before');
  assert.equal(before.recalled.ok, true);
  assert.deepEqual(before.recalled.hits.map((hit) => hit.record.id).sort(), ['rec_dnm_bee', 'rec_dnm_raven']);
  assert.ok(before.recalled.files.some((file) => file.recordId === 'rec_dnm_raven'));
  assert.ok(before.recalled.gaps.includes('渡鸦的记忆能维持多久'), 'gaps are recall output');
  assert.ok(before.recalled.questions.some((item) => item.question.id === 'q_dnm_other'));
  assert.ok(before.readRaven, 'read by id before DNM');
  assert.ok(before.readBee);
  assert.ok(before.projected.clues.some((clue) => clue.id === 'rec_dnm_raven'));
  assert.ok(before.projected.clues.some((clue) => clue.kind === 'question'));
  assert.equal(before.callbackOut.clues.length, 1);
  assert.equal(before.callbackOut.clues[0].kind, 'callback');
  assert.equal(before.callbackOut.clues[0].id, 'rec_dnm_raven');
  assert.ok(before.associated.candidates.some((candidate) => candidate.targetMemoryId === 'rec_dnm_bee'));
  assert.ok(before.indexed.hits.some((hit) => hit.recordId === 'rec_dnm_raven'));

  const added = addDnm(handle);
  assert.equal(added.ok, true);
  const dnmId = added.doNotMention.id;
  const recordsAfterAdd = repo.findRecords({}).length;

  const hidden = await probeAll(world, 'hidden');
  assert.equal(hidden.recalled.ok, true);
  assert.deepEqual(hidden.recalled.hits.map((hit) => hit.record.id), ['rec_dnm_bee']);
  assert.equal(hidden.recalled.files.some((file) => file.recordId === 'rec_dnm_raven'), false);
  assert.equal(hidden.recalled.files.some((file) => JSON.stringify(file).includes('渡鸦')), false);
  assert.deepEqual(hidden.recalled.gaps, [], 'gaps must be DNM-filtered too');
  assert.deepEqual(hidden.recalled.questions, [], 'question candidates must be DNM-filtered too');
  assert.equal(hidden.readRaven, null, 'read by id is a DNM surface');
  assert.ok(hidden.readBee, 'unrelated records remain readable');
  assert.equal(hidden.projected.clues.some((clue) => clue.id === 'rec_dnm_raven'), false);
  assert.equal(hidden.projected.clues.some((clue) => clue.kind === 'question'), false);
  assert.equal(hidden.projected.text.includes('渡鸦'), false);
  assert.equal(hidden.callbackOut.clues.length, 0, 'raw callback cannot bypass the DNM filter');
  assert.equal(hidden.callbackOut.text, '');
  assert.equal(hidden.associated.candidates.some((candidate) => candidate.targetMemoryId === 'rec_dnm_bee'), false);
  assert.equal(hidden.associated.candidates.length, 0);
  assert.equal(hidden.indexed.hits.some((hit) => hit.recordId === 'rec_dnm_raven'), false);

  // The record still exists verbatim: DoNotMention only filters, never deletes.
  assert.equal(repo.findRecords({}).length, recordsAfterAdd);
  assert.ok(repo.getRecord('rec_dnm_raven'));
  // Owner control plane still sees the managed record and the DNM entry.
  const controlList = handle.internal.control.list({ ...scoped(), query: '渡鸦' });
  assert.equal(controlList.ok, true);
  assert.ok(controlList.records.some((record) => record.id === 'rec_dnm_raven'));
  const dnmList = handle.internal.control.listDoNotMentions(scoped());
  assert.equal(dnmList.total, 1);
  assert.equal(dnmList.doNotMentions[0].activeNow, true);

  const revoked = revokeDnm(handle, dnmId);
  assert.equal(revoked.ok, true);
  assert.equal(revoked.changed, true);

  const restored = await probeAll(world, 'restored');
  assert.deepEqual(restored.recalled.hits.map((hit) => hit.record.id).sort(), ['rec_dnm_bee', 'rec_dnm_raven']);
  assert.ok(restored.recalled.gaps.includes('渡鸦的记忆能维持多久'));
  assert.ok(restored.recalled.questions.some((item) => item.question.id === 'q_dnm_other'));
  assert.ok(restored.readRaven, 'revoked DNM restores read');
  assert.ok(restored.projected.clues.some((clue) => clue.id === 'rec_dnm_raven'));
  assert.ok(restored.projected.clues.some((clue) => clue.kind === 'question'));
  assert.equal(restored.callbackOut.clues.length, 1);
  assert.equal(restored.callbackOut.clues[0].id, 'rec_dnm_raven');
  assert.ok(restored.associated.candidates.some((candidate) => candidate.targetMemoryId === 'rec_dnm_bee'));
  assert.ok(restored.indexed.hits.some((hit) => hit.recordId === 'rec_dnm_raven'));
  assert.ok(repo.getRecord('rec_dnm_raven'));
});

test('M15-07: DNM expiry restores visibility at the boundary; an invalid expiry fails closed (still filters)', async (t) => {
  const world = makeWorld(t);
  const { handle, repo, clock } = world;
  addRecord(repo, { id: 'rec_dnm_raven' });
  await handle.recall({ ...scoped(), query: 'prime-recall-service' });
  const added = addDnm(handle, { expiresAt: '2026-12-27T05:00:00.000Z' });
  assert.equal(added.ok, true);
  const dnmId = added.doNotMention.id;
  const recordBefore = structuredClone(repo.getRecord('rec_dnm_raven'));

  assert.equal(handle.read({ ...scoped(), id: 'rec_dnm_raven' }), null);
  assert.equal(handle.recall({ ...scoped(), query: '渡鸦' }).hits.length, 0);

  clock.now = '2026-12-27T04:59:59.999Z';
  assert.equal(handle.read({ ...scoped(), id: 'rec_dnm_raven' }), null);
  assert.equal(handle.recall({ ...scoped(), query: '渡鸦' }).hits.length, 0);

  // expiresAt <= now → inactive; the record has never been touched/deleted.
  clock.now = '2026-12-27T05:00:00.000Z';
  assert.ok(handle.read({ ...scoped(), id: 'rec_dnm_raven' }));
  assert.ok(handle.recall({ ...scoped(), query: '渡鸦' }).hits.some((hit) => hit.record.id === 'rec_dnm_raven'));
  const projected = await handle.internal.projectForStep({
    ...scoped(),
    query: '渡鸦',
    projection: { turnId: 't-expired', sections: [], context: [] },
  });
  assert.ok(projected.clues.some((clue) => clue.id === 'rec_dnm_raven'));
  assert.deepEqual(repo.getRecord('rec_dnm_raven'), recordBefore);
  assert.equal(repo.getDoNotMention(dnmId).state, 'active', 'expiry is a time read filter, not a state write');

  // An unreadable expiry must keep filtering (fail closed), not turn off DNM.
  const bad = addDnm(handle, { target: { kind: 'term', ref: '渡鸦' }, expiresAt: 'not-a-time' });
  assert.equal(bad.ok, false, 'control validates expiresAt before insert');
  repo.insertDoNotMention({
    id: 'dnm_bad_expiry',
    scope: OWNER_DESK,
    target: { kind: 'term', ref: '渡鸦' },
    source: 'owner',
    createdAt: NOW,
    expiresAt: 'not-a-time',
    state: 'active',
    revokedAt: null,
    updatedAt: NOW,
  });
  assert.equal(handle.read({ ...scoped(), id: 'rec_dnm_raven' }), null, 'invalid expiry ⇒ DNM still applies');
  assert.equal(handle.recall({ ...scoped(), query: '渡鸦' }).hits.length, 0);
});

test('M15-07: scope is honoured per session/channel (no over-filter, no leak) and all sources filter', async (t) => {
  const world = makeWorld(t);
  const { handle, repo } = world;
  addRecord(repo, { id: 'rec_dnm_raven' });
  addRecord(repo, { id: 'rec_dnm_bee', gist: BEE, herWords: '蜜蜂怎么回家' });
  await handle.recall({ ...scoped(), query: 'prime-recall-service' });

  // Unit-level scope matrix (also used by every path through dnm.mjs).
  assert.equal(scopeApplies(`session:${SESSION}`, SESSION, OWNER_DESK), true);
  assert.equal(scopeApplies(`session:${OTHER_SESSION}`, SESSION, OWNER_DESK), false);
  assert.equal(scopeApplies('channel:owner:desk', SESSION, OWNER_DESK), true);
  assert.equal(scopeApplies('owner:desk', SESSION, OWNER_DESK), true);
  assert.equal(scopeApplies('channel:group:g1', SESSION, OWNER_DESK), false);
  assert.equal(scopeApplies('session:other', SESSION, OWNER_DESK), false);
  assert.equal(scopeApplies('*', SESSION, OWNER_DESK), true);
  assert.equal(scopeApplies('all', SESSION, OWNER_DESK), true);
  assert.equal(scopeApplies('global', SESSION, OWNER_DESK), true);

  // A DNM scoped to the OTHER session must not filter this one ...
  const otherScoped = addDnm(handle, { scope: `session:${OTHER_SESSION}` });
  assert.equal(otherScoped.ok, true);
  assert.ok(handle.recall({ ...scoped(), query: '渡鸦' }).hits.some((hit) => hit.record.id === 'rec_dnm_raven'));
  assert.ok(handle.read({ ...scoped(), id: 'rec_dnm_raven' }));
  // ... but it must filter the named session.
  assert.equal(handle.recall({ ...scoped(OTHER_SESSION), query: '渡鸦' }).hits.length, 0);
  assert.equal(handle.read({ ...scoped(OTHER_SESSION), id: 'rec_dnm_raven' }), null);
  const otherProjection = await handle.internal.projectForStep({
    ...scoped(OTHER_SESSION),
    query: '渡鸦',
    projection: { turnId: 't-scope-other', sections: [], context: [] },
  });
  assert.equal(otherProjection.clues.some((clue) => clue.id === 'rec_dnm_raven'), false);
  revokeDnm(handle, otherScoped.doNotMention.id);

  // A channel-scoped DNM covers owner:desk; a foreign channel scope must not.
  const foreign = addDnm(handle, { scope: 'channel:group:g1' });
  assert.equal(foreign.ok, true);
  assert.ok(handle.recall({ ...scoped(), query: '渡鸦' }).hits.some((hit) => hit.record.id === 'rec_dnm_raven'));
  assert.ok(handle.read({ ...scoped(), id: 'rec_dnm_raven' }));
  revokeDnm(handle, foreign.doNotMention.id);

  const channelWide = addDnm(handle, { scope: 'channel:owner:desk' });
  assert.equal(handle.recall({ ...scoped(), query: '渡鸦' }).hits.length, 0);
  assert.equal(handle.read({ ...scoped(), id: 'rec_dnm_raven' }), null);
  const blockedProjection = await handle.internal.projectForStep({
    ...scoped(),
    query: '渡鸦',
    projection: { turnId: 't-scope-channel', sections: [], context: [] },
  });
  assert.equal(blockedProjection.clues.some((clue) => clue.id === 'rec_dnm_raven'), false);
  assert.equal(handle.internal.index.search({ ...scoped(), query: '渡鸦' }).hits.length, 0);
  revokeDnm(handle, channelWide.doNotMention.id);

  // Session-targeted DNM filters that session's recall/projection but not the other.
  const own = addDnm(handle, { scope: `session:${SESSION}` });
  assert.equal(handle.recall({ ...scoped(), query: '渡鸦' }).hits.length, 0);
  assert.ok(handle.recall({ ...scoped(OTHER_SESSION), query: '渡鸦' }).hits.length > 0);
  assert.equal(handle.read({ ...scoped(), id: 'rec_dnm_raven' }), null);
  assert.ok(handle.read({ ...scoped(OTHER_SESSION), id: 'rec_dnm_raven' }));
  revokeDnm(handle, own.doNotMention.id);

  // source owner / her / safety all filter (source is audit metadata only).
  for (const [index, source] of ['owner', 'her', 'safety'].entries()) {
    const recordId = `rec_dnm_source_${index}`;
    addRecord(repo, { id: recordId, gist: `来源测试${index} 渡鸦`, herWords: `来源测试${index}` });
    const added = addDnm(handle, { source, target: { kind: 'record', ref: recordId } });
    assert.equal(added.ok, true, source);
    assert.equal(added.doNotMention.source, source);
    assert.equal(handle.read({ ...scoped(), id: recordId }), null, `source=${source} must filter`);
    assert.equal(handle.recall({ ...scoped(), query: `来源测试${index}` }).hits.some((hit) => hit.record.id === recordId), false);
    assert.equal(handle.internal.index.search({ ...scoped(), query: `来源测试${index}` }).hits.length, 0);
    revokeDnm(handle, added.doNotMention.id);
    assert.ok(handle.read({ ...scoped(), id: recordId }));
  }
});

test('M15-07: Context Projection itself filters DNM for hits, questions and callbacks (pure projector)', () => {
  const nowMs = Date.parse(NOW);
  const rows = [
    {
      id: 'dnm_projection_1',
      scope: `session:${SESSION}`,
      target: { kind: 'term', ref: '渡鸦' },
      source: 'her',
      createdAt: NOW,
      expiresAt: null,
      state: 'active',
      revokedAt: null,
    },
  ];
  const dnm = makeDoNotMentionMatcher(activeDoNotMentions(rows, nowMs), {
    sessionId: SESSION,
    channelId: OWNER_DESK,
  });
  assert.equal(dnm.blocksRecord({ id: 'x', gist: '一只渡鸦', herWords: '' }), true);
  assert.equal(dnm.blocksQuestion({ text: '渡鸦能记多久', herWords: '', gap: { missing: '渡鸦的记忆' } }), true);

  const raven = recordRow({ id: 'rec_proj_raven' });
  const bee = recordRow({ id: 'rec_proj_bee', gist: BEE, herWords: '蜜蜂怎么回家' });
  const qRaven = { id: 'q_proj_raven', text: '渡鸦能记多久', herWords: '渡鸦', state: 'open' };
  const qBee = { id: 'q_proj_bee', text: '蜜蜂怎么认路', herWords: '蜜蜂', state: 'open' };

  const projection = createProjection({ dnm });
  const withHits = projection.project({
    mode: 'companion',
    turnId: 'proj-dnm-hits',
    hits: [{ record: raven, matchedWhy: 'x' }, { record: bee, matchedWhy: 'y' }],
    questions: [{ question: qRaven }, { question: qBee }],
  });
  assert.deepEqual(withHits.clues.map((clue) => clue.id), ['rec_proj_bee', 'q_proj_bee']);

  // raw hits alone (no recall) are still DNM-filtered
  const rawHits = projection.project({
    mode: 'companion',
    turnId: 'proj-dnm-rawhits',
    hits: [raven],
  });
  assert.equal(rawHits.clues.length, 0);
  assert.equal(rawHits.text, '');

  // callbacks need both the DNM filter and the callback quota
  const blockedCb = projection.project({
    mode: 'companion',
    turnId: 'proj-dnm-cb-blocked',
    callbacks: [{ record: raven, matchedWhy: 'x' }],
  });
  assert.equal(blockedCb.clues.length, 0);
  const allowedCb = projection.project({
    mode: 'companion',
    turnId: 'proj-dnm-cb-allowed',
    callbacks: [{ record: bee, matchedWhy: 'y' }],
  });
  assert.equal(allowedCb.clues.length, 1);
  assert.equal(allowedCb.clues[0].kind, 'callback');
  assert.equal(allowedCb.clues[0].id, 'rec_proj_bee');
  const taskCb = projection.project({ mode: 'task', turnId: 'proj-dnm-cb-task', callbacks: [bee] });
  assert.equal(taskCb.clues.length, 0, 'mode cannot bypass the DNM filter and task still has no callback quota');

  // A DNM scoped to another session must not over-filter this projection.
  const otherDnm = makeDoNotMentionMatcher(
    activeDoNotMentions(rows, nowMs),
    { sessionId: OTHER_SESSION, channelId: OWNER_DESK },
  );
  const otherProjection = createProjection({ dnm: otherDnm });
  const otherOut = otherProjection.project({
    mode: 'companion',
    turnId: 'proj-dnm-other',
    hits: [raven],
    questions: [{ question: qRaven }],
  });
  assert.ok(otherOut.clues.some((clue) => clue.id === 'rec_proj_raven'));

  // A revoked / expired row does not apply.
  const revokedDnm = makeDoNotMentionMatcher(
    activeDoNotMentions([{ ...rows[0], state: 'revoked', revokedAt: NOW }], nowMs),
    { sessionId: SESSION, channelId: OWNER_DESK },
  );
  assert.equal(revokedDnm.blocksRecord(raven), false);
  assert.equal(
    activeDoNotMentions([{ ...rows[0], expiresAt: '2026-12-27T03:59:59.000Z' }], nowMs).length,
    0,
  );

  // default recordFilter-less callbacks remain fail-closed without a DNM
  const noFilter = createProjection().project({
    mode: 'companion',
    turnId: 'proj-no-filter',
    callbacks: [{ record: bee }],
  });
  assert.equal(noFilter.clues.length, 0);
});

test('M15-07: association candidates are DNM-filtered on replay/state and hidden candidates cannot become notes', async (t) => {
  const world = makeWorld(t);
  const { handle, repo } = world;
  addRecord(repo, { id: 'rec_dnm_raven' });
  addRecord(repo, { id: 'rec_dnm_bee', gist: BEE, herWords: '蜜蜂怎么回家' });
  addEdge(repo, 'edge_dnm_assoc', 'rec_dnm_raven', 'rec_dnm_bee');

  const firstProjection = await handle.internal.projectForStep({
    ...scoped(),
    query: '渡鸦 人脸',
    projection: { turnId: 't-assoc-first', sections: [], context: [] },
  });
  assert.equal(firstProjection.ok, true);
  const first = handle.internal.associate({
    ...scoped(),
    opKey: 'assoc-replay-op',
    cue: '渡鸦 人脸',
  });
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);
  const candidate = first.candidates.find((item) => item.targetMemoryId === 'rec_dnm_bee');
  assert.ok(candidate, 'candidate exists before the DNM');
  const stateBefore = handle.internal.associationState(scoped());
  assert.ok(stateBefore.candidateIds.includes(candidate.id));

  const added = addDnm(handle, { target: { kind: 'record', ref: 'rec_dnm_bee' } });
  assert.equal(added.ok, true);

  // Same opKey + payload now replays WITHOUT the blocked candidate.
  const replay = handle.internal.associate({
    ...scoped(),
    opKey: 'assoc-replay-op',
    cue: '渡鸦 人脸',
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.candidates.some((item) => item.targetMemoryId === 'rec_dnm_bee'), false);
  assert.deepEqual(replay.candidates, []);

  const stateHidden = handle.internal.associationState(scoped());
  assert.equal(stateHidden.candidateIds.includes(candidate.id), false);
  assert.equal(stateHidden.candidates.length, 0);
  assert.equal(stateHidden.notes.length, 0);

  const blockedNote = handle.internal.record_understanding({
    ...scoped(),
    opKey: 'assoc-blocked-note',
    candidateId: candidate.id,
    herWords: '我想说那条蜜蜂的记忆。',
    sourceIds: ['rec_dnm_bee'],
    uncertainty: '可能记错了。',
  });
  assert.equal(blockedNote.ok, false);
  assert.equal(blockedNote.code, 'INVALID');
  assert.equal(blockedNote.reason, 'CANDIDATE_NOT_FOUND');

  // Revoke → the same turn-state candidate is visible again on read and replay.
  const revoked = revokeDnm(handle, added.doNotMention.id);
  assert.equal(revoked.ok, true);
  const stateBack = handle.internal.associationState(scoped());
  assert.ok(stateBack.candidateIds.includes(candidate.id));
  const replayBack = handle.internal.associate({
    ...scoped(),
    opKey: 'assoc-replay-op',
    cue: '渡鸦 人脸',
  });
  assert.ok(replayBack.candidates.some((item) => item.targetMemoryId === 'rec_dnm_bee'));

  // For completeness: a term DNM also hides an association whose edge text
  // would reveal the term (edge.why is checked, not only record ids).
  addDnm(handle, { target: { kind: 'term', ref: '蜜蜂' } });
  assert.equal(handle.internal.associationState(scoped()).candidates.length, 0);
});

test('M15-07: direct recall service re-checks scope/expiry/revoked (no provider-only filtering)', (t) => {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  addRecord(repo, { id: 'rec_dnm_direct' });
  addQuestion(repo, { id: 'q_dnm_direct', text: '渡鸦能记多久' });

  const recall = createRecallService({ store: repo, now: () => NOW });
  const request = { ...scoped(), query: '渡鸦', questionId: 'q_dnm_direct' };
  let result = recall.recall(request);
  assert.ok(result.hits.some((hit) => hit.record.id === 'rec_dnm_direct'));
  assert.ok(result.gaps.length > 0);

  repo.insertDoNotMention({
    id: 'dnm_direct_1',
    scope: `session:${SESSION}`,
    target: { kind: 'term', ref: '渡鸦' },
    source: 'safety',
    createdAt: NOW,
    expiresAt: null,
    state: 'active',
    revokedAt: null,
    updatedAt: NOW,
  });
  result = recall.recall(request);
  assert.equal(result.hits.length, 0);
  assert.deepEqual(result.gaps, []);
  assert.equal(recall.read({ ...scoped(), id: 'rec_dnm_direct' }), null);

  // Different session is not filtered by a session-scoped entry.
  const other = recall.recall({ ...scoped(OTHER_SESSION), query: '渡鸦' });
  assert.ok(other.hits.some((hit) => hit.record.id === 'rec_dnm_direct'));

  // Unknown future clock fails closed rather than skipping expiry/DNM.
  const broken = createRecallService({ store: repo, now: () => 'not-a-time' });
  const unavailable = broken.recall(request);
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.code, 'UNAVAILABLE');
  assert.deepEqual(unavailable.hits, []);
});

test('M15-07: owner export is a DNM hard-filtered read path too (redacted and full, per session scope)', async (t) => {
  const world = makeWorld(t);
  const { handle, repo } = world;
  addRecord(repo, { id: 'rec_dnm_raven' });
  addRecord(repo, { id: 'rec_dnm_bee', gist: BEE, herWords: '蜜蜂怎么回家' });
  await handle.recall({ ...scoped(), query: 'prime-recall-service' });

  const cleanup = createCleanupService({
    store: repo,
    now: () => world.clock.now,
    isEnabled: () => true,
    authorize: (request) => (
      request?.sessionId === SESSION || request?.sessionId === OTHER_SESSION
    ) && (request?.context?.channelId ?? request?.channelId) === OWNER_DESK,
  });
  const exportReq = { ...scoped() };
  const before = cleanup.exportData(exportReq);
  assert.equal(before.ok, true);
  assert.deepEqual(before.records.map((record) => record.id).sort(), ['rec_dnm_bee', 'rec_dnm_raven']);

  const added = addDnm(handle);
  assert.equal(added.ok, true);
  for (const redact of [true, false]) {
    const exported = cleanup.exportData({ ...exportReq, redact });
    assert.equal(exported.ok, true);
    assert.equal(exported.records.some((record) => record.id === 'rec_dnm_raven'), false, `redact=${redact}`);
    assert.equal(JSON.stringify(exported).includes('渡鸦'), false, `redact=${redact}`);
    assert.ok(exported.records.some((record) => record.id === 'rec_dnm_bee'));
    assert.ok(exported.counts.omittedDoNotMention >= 1);
  }
  revokeDnm(handle, added.doNotMention.id);
  assert.ok(cleanup.exportData(exportReq).records.some((record) => record.id === 'rec_dnm_raven'));

  // The export applies the session dimension of DNM scope as well.
  const otherScoped = addDnm(handle, { scope: `session:${OTHER_SESSION}` });
  assert.equal(otherScoped.ok, true);
  assert.ok(cleanup.exportData({ ...scoped(), redact: false }).records.some((record) => record.id === 'rec_dnm_raven'));
  assert.equal(
    cleanup.exportData({ ...scoped(OTHER_SESSION), redact: false }).records.some((record) => record.id === 'rec_dnm_raven'),
    false,
  );
});

test('M15-07: production projection runtime re-filters a bypassing recallPort output itself', async (t) => {
  const world = makeWorld(t);
  const { handle, repo } = world;
  addRecord(repo, { id: 'rec_dnm_raven' });
  addRecord(repo, { id: 'rec_dnm_bee', gist: BEE, herWords: '蜜蜂怎么回家' });
  addQuestion(repo, { id: 'q_dnm_runtime', text: '渡鸦能记多久' });
  await handle.recall({ ...scoped(), query: 'prime-recall-service' });
  const added = addDnm(handle);
  assert.equal(added.ok, true);

  // Deliberately poisoned port: it returns the blocked record/question without
  // any recall filtering. The production runtime must apply its own DNM gate.
  const runtime = createProjectionRuntime({
    store: repo,
    now: () => world.clock.now,
    recallPort: {
      recall: () => ({
        ok: true,
        hits: [
          { record: repo.getRecord('rec_dnm_raven'), matchedWhy: 'raw-port' },
          { record: repo.getRecord('rec_dnm_bee'), matchedWhy: 'raw-port' },
        ],
        questions: [{ question: repo.getQuestion('q_dnm_runtime'), matchedWhy: 'raw-port' }],
        gaps: ['渡鸦的记忆能维持多久'],
        files: [],
        errors: [],
      }),
    },
  });
  const out = await runtime.projectForStep({
    sessionId: SESSION,
    context: { channelId: OWNER_DESK },
    query: '渡鸦',
    turnId: 't-runtime-bypass',
    callbacks: [{ record: repo.getRecord('rec_dnm_raven'), matchedWhy: 'raw-port' }],
  });
  assert.equal(out.ok, true);
  assert.equal(out.clues.some((clue) => clue.id === 'rec_dnm_raven'), false);
  assert.equal(out.clues.some((clue) => clue.kind === 'question'), false);
  assert.equal(out.clues.some((clue) => clue.kind === 'callback'), false);
  assert.ok(out.clues.some((clue) => clue.id === 'rec_dnm_bee'));
  assert.equal(out.text.includes('渡鸦'), false);

  revokeDnm(handle, added.doNotMention.id);
  const restored = await runtime.projectForStep({
    sessionId: SESSION,
    context: { channelId: OWNER_DESK },
    query: '渡鸦',
    turnId: 't-runtime-restored',
  });
  assert.ok(restored.ok);
  assert.ok(restored.clues.some((clue) => clue.id === 'rec_dnm_raven'));
  assert.ok(restored.clues.some((clue) => clue.kind === 'question'));
});

test('M15-07 (review high): forged top-level channelId cannot bypass channel-scope DNM in association entries', async (t) => {
  const world = makeWorld(t);
  const { handle, repo } = world;
  addRecord(repo, { id: 'rec_dnm_raven' });
  addRecord(repo, { id: 'rec_dnm_bee', gist: BEE, herWords: '蜜蜂怎么回家' });
  addEdge(repo, 'edge_dnm_forged_channel', 'rec_dnm_raven', 'rec_dnm_bee');

  await handle.internal.projectForStep({
    ...scoped(),
    query: '渡鸦 人脸',
    projection: { turnId: 't-forged-channel', sections: [], context: [] },
  });
  const first = handle.internal.associate({
    ...scoped(),
    opKey: 'assoc-forged-channel',
    cue: '渡鸦 人脸',
  });
  assert.equal(first.ok, true);
  const candidate = first.candidates.find((item) => item.targetMemoryId === 'rec_dnm_bee');
  assert.ok(candidate);

  const added = addDnm(handle, {
    scope: 'channel:owner:desk',
    target: { kind: 'record', ref: 'rec_dnm_bee' },
  });
  assert.equal(added.ok, true);
  assert.equal(handle.internal.associationState(scoped()).candidates.length, 0);

  // Same valid Session-Gate context, but forged top-level channelId values.
  const forgedNote = handle.internal.record_understanding({
    ...scoped(),
    channelId: 'channel:group:forged',
    opKey: 'forged-channel-note',
    candidateId: candidate.id,
    herWords: '我想说那条蜜蜂的记忆。',
    sourceIds: ['rec_dnm_bee'],
    uncertainty: '可能记错了。',
  });
  assert.equal(forgedNote.ok, false);
  assert.equal(forgedNote.code, 'INVALID');
  assert.equal(forgedNote.reason, 'CANDIDATE_NOT_FOUND');

  const forgedMark = handle.internal.association.markCandidate({
    ...scoped(),
    channelId: 'channel:group:forged',
    candidateId: candidate.id,
    status: 'searched',
  });
  assert.equal(forgedMark.ok, false);
  assert.equal(forgedMark.code, 'INVALID');
  assert.equal(forgedMark.reason, 'CANDIDATE_NOT_FOUND');
  assert.equal(handle.internal.associationState(scoped()).candidates.length, 0);

  // record_understanding / markCandidate are also blocked without any forged
  // field (normal channel-scope DNM), and the candidate is still intact on revoke.
  revokeDnm(handle, added.doNotMention.id);
  assert.ok(handle.internal.associationState(scoped()).candidateIds.includes(candidate.id));
  assert.ok(handle.internal.association.markCandidate({
    ...scoped(),
    candidateId: candidate.id,
    status: 'searched',
  }).ok);

  // Term-target DNM + other channel syntax also resists the forged top-level value.
  const termDnm = addDnm(handle, {
    scope: 'channel:owner:desk',
    target: { kind: 'term', ref: '蜜蜂' },
  });
  assert.equal(termDnm.ok, true);
  assert.equal(handle.internal.associationState(scoped()).candidates.length, 0);
  const forgedTerm = handle.internal.record_understanding({
    ...scoped(),
    channelId: 'owner:desk',
    opKey: 'forged-channel-term-note',
    candidateId: candidate.id,
    herWords: '换个伪造值。',
    sourceIds: ['rec_dnm_bee'],
    uncertainty: '测试。',
  });
  assert.equal(forgedTerm.ok, false);
  assert.equal(forgedTerm.reason, 'CANDIDATE_NOT_FOUND');
});

test('M15-07 (review medium): term DNM covers question.whyNow/gap.known/gap.guesses and record.anchorSourceRef', async (t) => {
  const world = makeWorld(t);
  const { handle, repo } = world;
  const term = '绝密代号Q';
  addInterest(repo, { id: 'int_dnm_secondary_1' });
  addInterest(repo, { id: 'int_dnm_secondary_2' });
  addInterest(repo, { id: 'int_dnm_secondary_3' });
  addQuestion(repo, {
    id: 'q_dnm_whynow',
    interestId: 'int_dnm_secondary_1',
    text: '普通问题甲',
    herWords: '普通原话甲',
    gap: { known: ['普通已知'], missing: '普通缺口甲', guesses: [] },
    whyNow: `因为${term}`,
  });
  addQuestion(repo, {
    id: 'q_dnm_known',
    interestId: 'int_dnm_secondary_2',
    text: '普通问题乙',
    herWords: '普通原话乙',
    gap: { known: [term], missing: '普通缺口乙', guesses: [] },
    whyNow: '普通原因乙',
  });
  addQuestion(repo, {
    id: 'q_dnm_guesses',
    interestId: 'int_dnm_secondary_3',
    text: '普通问题丙',
    herWords: '普通原话丙',
    gap: { known: ['普通已知'], missing: '普通缺口丙', guesses: [term] },
    whyNow: '普通原因丙',
  });
  addRecord(repo, {
    id: 'rec_dnm_anchor_ref',
    entry: 'anchor',
    anchorKind: 'owner_directive',
    anchorSourceRef: `来源：${term} 的指令`,
    ownerConfirmed: 1,
    reviewAt: '2028-01-01T00:00:00.000Z',
    gist: '普通内容',
    herWords: '普通原话',
  });
  await handle.recall({ ...scoped(), query: 'prime-recall-service' });

  const before = handle.recall({ ...scoped(), query: '普通', topK: 10 });
  assert.ok(before.questions.length >= 3);
  assert.ok(before.hits.some((hit) => hit.record.id === 'rec_dnm_anchor_ref'));

  const added = addDnm(handle, { target: { kind: 'term', ref: term } });
  assert.equal(added.ok, true);

  const after = handle.recall({ ...scoped(), query: '普通', topK: 10 });
  assert.equal(after.ok, true);
  assert.equal(JSON.stringify(after.questions).includes(term), false);
  assert.equal(JSON.stringify(after.hits).includes(term), false);
  assert.equal(after.questions.length, 0, 'all three secondary-field questions are filtered');
  assert.equal(after.hits.some((hit) => hit.record.id === 'rec_dnm_anchor_ref'), false);
  assert.equal(handle.read({ ...scoped(), id: 'rec_dnm_anchor_ref' }), null);

  // The whole object is gone, not just the gist: revoke restores it untouched.
  revokeDnm(handle, added.doNotMention.id);
  const restored = handle.recall({ ...scoped(), query: '普通', topK: 10 });
  assert.equal(restored.questions.length >= 3, true);
  assert.ok(restored.hits.some((hit) => hit.record.id === 'rec_dnm_anchor_ref'));
});

test('M15-07 (review time): validTo===now is hidden and an unreadable now fails closed in the projection runtime', async (t) => {
  const world = makeWorld(t);
  const { repo, clock } = world;
  addRecord(repo, { id: 'rec_dnm_valid_to', validTo: NOW });
  addRecord(repo, { id: 'rec_dnm_alive' });

  const runtime = createProjectionRuntime({
    store: repo,
    now: () => clock.now,
    recallPort: {
      recall: () => ({
        ok: true,
        hits: [
          { record: repo.getRecord('rec_dnm_valid_to'), matchedWhy: 'raw-port' },
          { record: repo.getRecord('rec_dnm_alive'), matchedWhy: 'raw-port' },
        ],
        questions: [],
        gaps: [],
        files: [],
        errors: [],
      }),
    },
  });
  const boundary = await runtime.projectForStep({
    sessionId: SESSION,
    context: { channelId: OWNER_DESK },
    query: '普通',
    turnId: 't-validto-boundary',
  });
  assert.equal(boundary.ok, true);
  assert.equal(boundary.clues.some((clue) => clue.id === 'rec_dnm_valid_to'), false);
  assert.ok(boundary.clues.some((clue) => clue.id === 'rec_dnm_alive'));

  clock.now = 'not-a-time';
  const broken = await runtime.projectForStep({
    sessionId: SESSION,
    context: { channelId: OWNER_DESK },
    query: '普通',
    turnId: 't-validto-badclock',
  });
  assert.equal(broken.ok, false);
  assert.equal(broken.code, 'UNAVAILABLE');
  assert.deepEqual(broken.clues, []);
  assert.equal(broken.text, '');
});
