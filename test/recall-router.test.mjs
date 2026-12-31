import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { createIndexer } from '../src/indexer/indexer.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { createProjectionRuntime } from '../src/provider/projection-runtime.mjs';
import { callbackAllowance, createProjection } from '../src/services/projection.mjs';
import {
  createRecallService,
  MODE_AFFINITY,
  modeAffinity,
  RECALL_CODES,
} from '../src/services/recall-service.mjs';
import {
  describeModeShare,
  MODE_DEFAULT,
  routeMode,
} from '../src/services/mode-router.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';

const NOW = '2027-02-01T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const CONTEXT = { channelId: OWNER_DESK };
const SESSION = 'desk-1';

let seq = 0;

function recordRow(overrides = {}) {
  seq += 1;
  return {
    id: `rec_router_${seq}`,
    kind: 'semantic',
    entry: 'curiosity',
    domain: 'world',
    gist: '渡鸦能记住人脸，实验记录持续数年',
    herWords: '原来能记好几年，不过实验只有 12 只鸟',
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

function addRecord(repo, id, overrides = {}) {
  return repo.insertRecord(recordRow({ id, ...overrides }));
}

function makeRepo(t) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  return { db, repo };
}

function makeRecall(repo, options = {}) {
  return createRecallService({ store: repo, now: () => NOW, ...options });
}

function ownerRecall(recall, extra = {}) {
  return recall.recall({
    sessionId: SESSION,
    context: CONTEXT,
    query: '渡鸦',
    ...extra,
  });
}

function addQuestion(repo, overrides = {}) {
  const n = ++seq;
  const interestId = overrides.interestId ?? `int_router_${n}`;
  if (!repo.getInterest(interestId)) {
    repo.insertInterest({
      id: interestId,
      herWords: '渡鸦能记多久',
      whyInteresting: '想知道答案',
      fromEventIds: [],
      state: 'open',
      seenAt: NOW,
      createdAt: NOW,
      updatedAt: NOW,
    });
  }
  return repo.insertQuestion({
    id: overrides.id ?? `q_router_${n}`,
    interestId,
    text: '渡鸦能记多久',
    herWords: '渡鸦能记多久',
    gap: { known: [], missing: '能记多久', guesses: [] },
    whyNow: '此刻想问',
    origin: 'conversation',
    state: 'open',
    askCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Mode Router
// ---------------------------------------------------------------------------

test('mode router: explicit > intent > cue words > default mixed, and every decision explains itself', () => {
  const explicit = routeMode({ mode: 'task', query: '今晚好累，陪我聊聊' });
  assert.equal(explicit.mode, 'task', 'an explicit mode wins');
  assert.equal(explicit.source, 'explicit');

  const intent = routeMode({ intent: 'companion', query: '帮我改代码' });
  assert.equal(intent.mode, 'companion');
  assert.equal(intent.source, 'intent');

  const task = routeMode({ query: '帮我看看这个报错' });
  assert.equal(task.mode, 'task');
  assert.equal(task.source, 'cue-task');
  assert.ok(task.signals.task.includes('帮我'));
  assert.match(task.reason, /task cue words/);

  const companion = routeMode('今晚好累，想和你聊聊');
  assert.equal(companion.mode, 'companion');
  assert.equal(companion.source, 'cue-companion');
  assert.ok(companion.signals.companion.includes('好累'));
  assert.ok(companion.signals.companion.includes('聊聊'));

  const both = routeMode({ query: '帮我修代码，然后陪我聊聊好累' });
  assert.equal(both.mode, 'mixed', 'mixed signals are ambiguous and default to mixed');
  assert.equal(both.source, 'ambiguous');
  assert.ok(both.signals.task.length > 0 && both.signals.companion.length > 0);

  const ambiguous = routeMode({ query: '渡鸦能记多久' });
  assert.equal(ambiguous.mode, MODE_DEFAULT);
  assert.equal(ambiguous.source, 'default');
  assert.equal(ambiguous.signals.task.length, 0);
  assert.equal(ambiguous.signals.companion.length, 0);

  // unknown/invalid explicit mode is not trusted; cue words/default decide.
  assert.equal(routeMode({ mode: 'bogus', query: '渡鸦能记多久' }).mode, 'mixed');
  assert.equal(routeMode({ mode: 'bogus', query: '帮我看看这个报错' }).mode, 'task');

  // raw novelty / score fields are not inputs to routing (pure cue-word rule).
  assert.deepEqual(
    routeMode({ query: '渡鸦能记多久', novelty: 1, scores: { novel: 1 } }),
    routeMode({ query: '渡鸦能记多久' }),
  );

  // the derived trace is deterministic / recomputable (read-only, not persisted).
  const a = routeMode({ query: '帮我看看这个报错' });
  const b = routeMode({ query: '帮我看看这个报错' });
  assert.deepEqual(a, b);

  assert.equal(callbackAllowance(task.mode), 0, 'task callback quota is 0');
  assert.equal(callbackAllowance(companion.mode), 1);
  assert.equal(callbackAllowance(ambiguous.mode), 1, 'mixed at most 1');
});

test('mode router: describeModeShare is descriptive only (her self-initiated turns, user-requested excluded)', () => {
  const share = describeModeShare([
    { mode: 'task' },
    { mode: 'companion' },
    { mode: 'mixed' },
    { mode: 'task', userRequested: true },
    { mode: 'task', selfInitiated: false },
    { mode: 'bogus' },
  ]);
  assert.equal(share.total, 3);
  assert.equal(share.task, 1);
  assert.equal(share.companion, 1);
  assert.equal(share.mixed, 1);
  assert.equal(share.taskShare, 0.333333);
  assert.equal(share.target, 0.33);
  assert.equal(share.descriptiveOnly, true);
  assert.equal(describeModeShare([]), null);
});

// ---------------------------------------------------------------------------
// Three-turn mode sequence: ranking only, same facts every mode, zero writes
// ---------------------------------------------------------------------------

test('three mode turns: cue words route the mode, domain affinity re-orders only, facts stay identical', (t) => {
  const { repo } = makeRepo(t);
  addRecord(repo, 'rec_task', { domain: 'task' });
  addRecord(repo, 'rec_shared', { domain: 'shared' });
  addRecord(repo, 'rec_self', { domain: 'self' });
  const recall = makeRecall(repo);
  const before = structuredClone(repo.findRecords({}));
  const evidenceBefore = repo.findEvidence({}).length;

  // turn 1: task cue words
  const turn1 = ownerRecall(recall, { query: '帮我查一下渡鸦', topK: 3 });
  assert.equal(turn1.ok, true);
  assert.equal(turn1.mode, 'task');
  assert.equal(turn1.modeSource, 'cue-task');
  assert.ok(turn1.modeReason.includes('task cue words'));
  assert.equal(turn1.hits[0].record.id, 'rec_task');
  assert.equal(turn1.hits.length, 3);

  // turn 2: companion cue words
  const turn2 = ownerRecall(recall, { query: '今晚好累，陪我聊聊渡鸦', topK: 3 });
  assert.equal(turn2.ok, true);
  assert.equal(turn2.mode, 'companion');
  assert.equal(turn2.modeSource, 'cue-companion');
  assert.equal(turn2.hits[0].record.id, 'rec_shared');

  // turn 3: ambiguous -> default mixed
  const turn3 = ownerRecall(recall, { query: '渡鸦能记多久', topK: 3 });
  assert.equal(turn3.ok, true);
  assert.equal(turn3.mode, 'mixed');
  assert.equal(turn3.modeSource, 'default');
  assert.ok(turn3.modeSignals.task.length === 0 && turn3.modeSignals.companion.length === 0);

  // Same facts across modes: the record object is identical apart from ranking.
  const find = (res, id) => res.hits.find((hit) => hit.record.id === id).record;
  for (const id of ['rec_task', 'rec_shared', 'rec_self']) {
    assert.deepEqual(find(turn1, id), find(turn2, id));
    assert.deepEqual(find(turn2, id), find(turn3, id));
  }
  assert.equal(find(turn1, 'rec_task').confidence, 0.5);
  assert.equal(find(turn1, 'rec_task').validFrom, '2026-12-01T00:00:00.000Z');
  assert.equal(find(turn1, 'rec_task').state, 'provisional');
  assert.equal(repo.findEvidence({}).length, evidenceBefore);

  // ordering flipped only by modeAffinity
  assert.ok(modeAffinity('task', 'task') > modeAffinity('task', 'shared'));
  assert.ok(modeAffinity('companion', 'shared') > modeAffinity('companion', 'task'));
  assert.ok(MODE_AFFINITY.task.task > MODE_AFFINITY.task.shared);

  assert.deepEqual(repo.findRecords({}), before, 'three mode turns change no record');
  assert.equal(repo.findTouches({}).length, 0);
});

test('mode never widens permission: every mode still fails closed for non-owner / paused / DNM / non-live states', (t) => {
  const { repo } = makeRepo(t);
  addRecord(repo, 'rec_visible');
  addRecord(repo, 'rec_provisional', { state: 'provisional' });
  for (const state of ['disputed', 'expired', 'retracted', 'forgotten', 'superseded']) {
    addRecord(repo, `rec_${state}`, { state });
  }
  addRecord(repo, 'rec_paused', { paused: true });
  addRecord(repo, 'rec_other_scope', { scope: 'shared' });
  addRecord(repo, 'rec_expired_by_time', { expiresAt: '2026-12-31T00:00:00.000Z' });
  addRecord(repo, 'rec_dormant', { curiosityState: 'dormant' });
  const recall = makeRecall(repo);
  // A dedicated record is hidden only by DoNotMention (record target).
  addRecord(repo, 'rec_dnm_only');
  repo.insertDoNotMention({
    id: `dnm_router_${++seq}`,
    scope: OWNER_DESK,
    target: { kind: 'record', ref: 'rec_dnm_only' },
    source: 'owner',
    createdAt: NOW,
    expiresAt: null,
    state: 'active',
    revokedAt: null,
    updatedAt: NOW,
  });

  const idsByMode = {};
  for (const mode of ['companion', 'task', 'mixed']) {
    const res = ownerRecall(recall, { mode, topK: 50 });
    assert.equal(res.ok, true);
    assert.equal(res.mode, mode);
    assert.equal(res.modeSource, 'explicit');
    const ids = res.hits.map((hit) => hit.record.id).sort();
    assert.deepEqual(ids, ['rec_provisional', 'rec_visible']);
    idsByMode[mode] = ids;
    assert.equal(res.hits.some((hit) => hit.record.id === 'rec_dormant'), false);
  }
  assert.deepEqual(idsByMode.task, idsByMode.companion);

  // strong cue may bring back the dormant one — marked as dormant, low priority, state unchanged.
  for (const mode of ['companion', 'task', 'mixed']) {
    const res = ownerRecall(recall, { mode, topK: 50, strongCue: true });
    const dormantHit = res.hits.find((hit) => hit.record.id === 'rec_dormant');
    assert.ok(dormantHit, `dormant strong-cue candidate appears in ${mode}`);
    assert.equal(dormantHit.dormant, true);
    assert.equal(res.hits[res.hits.length - 1].record.id, 'rec_dormant');
    assert.equal(repo.getRecord('rec_dormant').curiosityState, 'dormant');
  }

  // Mode never becomes an authorization bypass.
  for (const mode of ['companion', 'task', 'mixed']) {
    const denied = recall.recall({
      sessionId: SESSION,
      context: { channelId: 'group:g1' },
      query: '渡鸦',
      mode,
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, RECALL_CODES.NOT_OWNER);
    assert.deepEqual(denied.hits, []);
    assert.equal(denied.mode, mode);
  }
});

// ---------------------------------------------------------------------------
// M15-03 Indexer as the candidate source
// ---------------------------------------------------------------------------

test('M15-04 indexer: recall uses indexer.search candidates and re-applies every hard filter itself', (t) => {
  const { repo } = makeRepo(t);
  addRecord(repo, 'rec_ix_visible');
  addRecord(repo, 'rec_ix_paused', { paused: true });
  addRecord(repo, 'rec_ix_disputed', { state: 'disputed' });
  addRecord(repo, 'rec_ix_expired', { expiresAt: '2026-12-31T00:00:00.000Z' });
  addRecord(repo, 'rec_ix_scope', { scope: 'shared' });
  addRecord(repo, 'rec_ix_dnm');
  repo.insertDoNotMention({
    id: `dnm_router_${++seq}`,
    scope: OWNER_DESK,
    target: { kind: 'record', ref: 'rec_ix_dnm' },
    source: 'owner',
    createdAt: NOW,
    expiresAt: null,
    state: 'active',
    revokedAt: null,
    updatedAt: NOW,
  });

  const indexer = createIndexer({ repository: repo, now: () => NOW });
  const caught = indexer.catchUp();
  assert.equal(caught.ok, true);

  let searchCalls = 0;
  const spyIndexer = {
    ...indexer,
    search(cue, opts) {
      searchCalls += 1;
      assert.equal(opts.sessionId, SESSION);
      assert.equal(opts.channelId, OWNER_DESK);
      assert.equal(opts.limit, 100);
      return indexer.search(cue, opts);
    },
  };
  const recall = makeRecall(repo, { indexer: spyIndexer });
  const viaIndex = ownerRecall(recall, { query: '渡鸦', topK: 50 });
  assert.equal(viaIndex.ok, true);
  assert.equal(searchCalls, 1);
  assert.equal(viaIndex.candidateSource, 'indexer');
  assert.ok(viaIndex.indexBackend === 'fts5' || viaIndex.indexBackend === 'keyword');
  assert.deepEqual(viaIndex.hits.map((hit) => hit.record.id), ['rec_ix_visible']);

  // A poisoned/permissive indexer cannot bypass recall's own hard filters.
  const allIds = repo.findRecords({}).map((record) => record.id);
  const poisoned = makeRecall(repo, {
    indexer: {
      search: () => ({
        ok: true,
        backend: 'fts5',
        hits: allIds.map((recordId) => ({
          recordId, score: 1, relevance: 1, matchedTerms: ['渡鸦'], via: 'fts5', dormant: false,
        })),
      }),
    },
  });
  const poisonedOut = ownerRecall(poisoned, { query: '渡鸦', topK: 50 });
  assert.equal(poisonedOut.ok, true);
  assert.equal(poisonedOut.candidateSource, 'indexer');
  assert.deepEqual(poisonedOut.hits.map((hit) => hit.record.id), ['rec_ix_visible']);

  // If the indexer throws / is unavailable the canonical keyword scan is the fallback.
  const broken = makeRecall(repo, { indexer: { search: () => { throw new Error('index down'); } } });
  const brokenOut = ownerRecall(broken, { query: '渡鸦', topK: 50 });
  assert.equal(brokenOut.ok, true);
  assert.equal(brokenOut.candidateSource, 'scan');
  assert.deepEqual(brokenOut.hits.map((hit) => hit.record.id), ['rec_ix_visible']);

  const emptyIndex = makeRecall(repo, { indexer: { search: () => ({ ok: true, hits: [] }) } });
  const emptyOut = ownerRecall(emptyIndex, { query: '渡鸦', topK: 50 });
  assert.equal(emptyOut.candidateSource, 'scan');
  assert.deepEqual(emptyOut.hits.map((hit) => hit.record.id), ['rec_ix_visible']);
});

// ---------------------------------------------------------------------------
// OpenQuestion information-gain ranking; raw novelty is never an input
// ---------------------------------------------------------------------------

test('open questions rank by expectedInfoGain × learnability ÷ (cost+1), not raw novelty', (t) => {
  const { repo } = makeRepo(t);
  const high = addQuestion(repo, {
    id: 'q_ig_high',
    text: '渡鸦能记多久',
    expectedInfoGain: 0.9,
    learnability: 0.9,
    cost: { queries: 0, fetches: 0 },
  });
  const low = addQuestion(repo, {
    id: 'q_ig_low',
    text: '渡鸦的记忆能维持多久',
    expectedInfoGain: 0.3,
    learnability: 0.4,
    cost: { queries: 2, fetches: 2 },
  });
  const noEstimate = addQuestion(repo, { id: 'q_ig_none', text: '渡鸦还会认谁' });

  const res = ownerRecall(makeRecall(repo), { query: '渡鸦', topK: 5 });
  const ids = res.questions.map((item) => item.question.id);
  assert.ok(ids.indexOf(high.id) < ids.indexOf(low.id));
  assert.equal(ids[ids.length - 1], noEstimate.id);
  const highScore = res.questions.find((item) => item.question.id === high.id).score;
  const lowScore = res.questions.find((item) => item.question.id === low.id).score;
  assert.ok(highScore > lowScore);
  assert.equal(res.questions.find((item) => item.question.id === noEstimate.id).score, null);
  assert.equal(highScore, (0.9 * 0.9) / 1);
  assert.equal(lowScore, (0.3 * 0.4) / 5);

  // A fake question carrying a huge raw-novelty score must not outrank the
  // formula: novelty/scores are not read at all (the score stays identical).
  const questionBase = {
    id: 'q_base', interestId: 'i', text: '渡鸦能记多久', herWords: '渡鸦能记多久',
    state: 'open', expectedInfoGain: 0.5, learnability: 0.5,
    cost: { queries: 1, fetches: 0 }, createdAt: NOW, updatedAt: NOW,
  };
  const fakeStore = {
    findRecords: () => [],
    getRecord: () => null,
    findDoNotMentions: () => [],
    findQuestions: () => [
      questionBase,
      { ...questionBase, id: 'q_novel', novelty: 1, noveltySignal: { novelty: 1 }, scores: { novel: 1 } },
    ],
    getQuestion: () => null,
  };
  const fake = createRecallService({ store: fakeStore, now: () => NOW });
  const fakeRes = fake.recall({ sessionId: SESSION, context: CONTEXT, query: '渡鸦' });
  assert.equal(fakeRes.ok, true);
  assert.equal(fakeRes.questions.length, 2);
  assert.equal(fakeRes.questions[0].question.id, 'q_base', 'novelty-rich question is not boosted');
  assert.equal(fakeRes.questions[1].question.id, 'q_novel');
  assert.equal(fakeRes.questions[0].score, 0.125);
  assert.equal(fakeRes.questions[1].score, 0.125);
});

test('mode policy reaches projection: task disallows callbacks, companion/mixed allow at most one', () => {
  const taskMode = routeMode('帮我修复这个报错').mode;
  const companionMode = routeMode('今晚好累，陪我聊聊').mode;
  const mixedMode = routeMode('渡鸦能记多久').mode;

  assert.equal(taskMode, 'task');
  assert.equal(companionMode, 'companion');
  assert.equal(mixedMode, 'mixed');

  const record = recordRow({ id: 'rec_cb' });
  const callback = { record, matchedWhy: 'callback' };
  const make = (maxRecords) => createProjection({ recordFilter: () => true, maxRecords });
  const projection = make();
  const taskOut = projection.project({ mode: taskMode, callbacks: [callback], turnId: 'cb-task' });
  assert.equal(taskOut.clues.length, 0);
  const mixedOut = projection.project({ mode: mixedMode, callbacks: [callback], turnId: 'cb-mixed' });
  assert.equal(mixedOut.clues.length, 1);
  const companionOut = projection.project({ mode: companionMode, callbacks: [callback], turnId: 'cb-companion' });
  assert.equal(companionOut.clues.length, 1);
  assert.equal(callbackAllowance(taskMode), 0);
  assert.equal(callbackAllowance(mixedMode), 1);
});

test('ranking: same cue + same mode affinity -> importance / retrievalStrength decide the order', (t) => {
  const { repo } = makeRepo(t);
  addRecord(repo, 'rec_imp_hi', { importance: 0.9, retrievalStrength: 0.5 });
  addRecord(repo, 'rec_imp_lo', { importance: 0.2, retrievalStrength: 0.5 });
  addRecord(repo, 'rec_ret_hi', { importance: 0.5, retrievalStrength: 1.0 });
  addRecord(repo, 'rec_ret_lo', { importance: 0.5, retrievalStrength: 0.1 });
  const res = ownerRecall(makeRecall(repo), { query: '渡鸦', topK: 10 });
  const scoreOf = (id) => res.hits.find((hit) => hit.record.id === id).score;
  assert.ok(scoreOf('rec_imp_hi') > scoreOf('rec_imp_lo'), 'higher importance ranks higher');
  assert.ok(scoreOf('rec_ret_hi') > scoreOf('rec_ret_lo'), 'higher retrievalStrength ranks higher');
  assert.ok(scoreOf('rec_imp_hi') > scoreOf('rec_ret_lo'));
  assert.equal(res.hits[0].retrievalStrength !== undefined, true);
});

function recallRouterDescriptor() {
  const ledger = [{ id: SESSION, context: { channelId: OWNER_DESK } }];
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:recall-router',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'recall-router-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => true,
    isPaused: () => false,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => id === SESSION,
    sessions: () => ledger,
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r-router' }),
    transferStatus: () => null,
    sessionContext: () => ({ channelId: OWNER_DESK }),
    beforeMemoryStep: () => ({ channelId: OWNER_DESK }),
    contextForStep: (payload) => ({ channelId: OWNER_DESK, projection: payload?.projection ?? null }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
}

test('provider handle wiring: the automatically created M15-03 indexer becomes the recall candidate source', async (t) => {
  const { repo } = makeRepo(t);
  addRecord(repo, 'rec_provider_index');
  const provider = createAssociativeMemoryProvider({ repository: repo, now: () => NOW });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(recallRouterDescriptor());
  assert.equal(handle.bindSession(SESSION, { channelId: OWNER_DESK }).ok, true);

  const caught = handle.internal.maintenance.runIndex({ sessionId: SESSION, context: CONTEXT });
  assert.equal(caught.ok, true);

  const out = await handle.recall({ sessionId: SESSION, context: CONTEXT, query: '渡鸦', topK: 5 });
  assert.equal(out.ok, true);
  assert.equal(out.candidateSource, 'indexer');
  assert.ok(out.hits.some((hit) => hit.record.id === 'rec_provider_index'));
  assert.equal(out.mode, 'mixed');
  assert.equal(typeof out.modeSource, 'string');
  assert.equal(typeof out.modeReason, 'string');
});

// ---------------------------------------------------------------------------
// M15-04 review fixes: pending index visibility + projection uses routed mode
// ---------------------------------------------------------------------------

test('M15-04 pending fix: a canonical write after the last index pass is visible to immediate recall', (t) => {
  const { repo } = makeRepo(t);
  addRecord(repo, 'rec_pending_old');
  const indexer = createIndexer({ repository: repo, now: () => NOW });
  assert.equal(indexer.catchUp().ok, true);
  addRecord(repo, 'rec_pending_new');

  const direct = indexer.search('渡鸦', {
    limit: 100, sessionId: SESSION, channelId: OWNER_DESK, now: NOW,
  });
  assert.equal(direct.ok, true);
  assert.deepEqual(
    direct.hits.map((hit) => hit.recordId),
    ['rec_pending_old'],
    'the stale FTS path alone sees only the old hit',
  );
  assert.ok(indexer.getStatus().pending > 0);

  const out = ownerRecall(makeRecall(repo, { indexer }), { query: '渡鸦', topK: 50 });
  assert.equal(out.ok, true);
  assert.deepEqual(
    out.hits.map((hit) => hit.record.id).sort(),
    ['rec_pending_new', 'rec_pending_old'],
    'pending index state must union the canonical scan and see the new record',
  );
  assert.equal(out.candidateSource, 'indexer+scan');
  assert.ok(out.indexPending > 0);
});

test('M15-04 pending fix: handle.write -> immediate handle.recall keeps the not-yet-indexed new record', async (t) => {
  const { repo } = makeRepo(t);
  const provider = createAssociativeMemoryProvider({ repository: repo, now: () => NOW });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(recallRouterDescriptor());
  assert.equal(handle.bindSession(SESSION, { channelId: OWNER_DESK }).ok, true);

  // Load the lazy recall module first so the recall below is synchronous
  // (no extra event-loop turn for the scheduled catchUp to sneak in).
  const warm = await handle.recall({ sessionId: SESSION, context: CONTEXT, query: '渡鸦' });
  assert.equal(warm.ok, true);

  const anchor = (opKey, gist) => ({
    sessionId: SESSION,
    context: CONTEXT,
    action: 'record_anchor',
    request: {
      opKey,
      gist,
      herWords: `${gist}的原话`,
      kind: 'semantic',
      domain: 'world',
      anchorKind: 'preference',
      anchorSourceRef: `source-${opKey}`,
      ownerConfirmed: true,
      reviewAt: '2027-03-01T04:00:00.000Z',
    },
  });

  const oldWrite = handle.write(anchor('r4-pending-anchor-old', '渡鸦旧记录：能记住人脸'));
  assert.equal(oldWrite.ok, true, JSON.stringify(oldWrite));
  await handle.internal.index.whenIdle();
  const oldStatus = handle.internal.maintenance.indexStatus({ sessionId: SESSION, context: CONTEXT });
  assert.equal(oldStatus.pending, 0);

  const newWrite = handle.write(anchor('r4-pending-anchor-new', '渡鸦新记录：刚写下的那条'));
  assert.equal(newWrite.ok, true, JSON.stringify(newWrite));
  const pendingStatus = handle.internal.maintenance.indexStatus({ sessionId: SESSION, context: CONTEXT });
  assert.ok(pendingStatus.pending > 0, 'the new write is pending in the derived index');

  const out = await handle.recall({ sessionId: SESSION, context: CONTEXT, query: '渡鸦', topK: 5 });
  assert.equal(out.ok, true);
  const ids = out.hits.map((hit) => hit.record.id);
  assert.ok(ids.includes(oldWrite.recordId));
  assert.ok(ids.includes(newWrite.recordId), 'the just-written record must be visible immediately');
  assert.equal(out.candidateSource, 'indexer+scan');
  assert.ok(out.indexPending > 0);
});

test('M15-04 projection routing: missing mode is cue-routed (task/companion/mixed), not forced to mixed', async (t) => {
  const { repo } = makeRepo(t);
  addRecord(repo, 'rec_proj_task', { domain: 'task' });
  addRecord(repo, 'rec_proj_shared', { domain: 'shared' });
  const provider = createAssociativeMemoryProvider({ repository: repo, now: () => NOW });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(recallRouterDescriptor());
  assert.equal(handle.bindSession(SESSION, { channelId: OWNER_DESK }).ok, true);

  const ask = (query, turnId, extra = {}) => handle.internal.projectForStep({
    sessionId: SESSION,
    context: CONTEXT,
    query,
    projection: { turnId, sections: [], context: [] },
    ...extra,
  });

  const taskOut = await ask('帮我查一下渡鸦', 'r4-proj-task');
  assert.equal(taskOut.ok, true);
  assert.equal(taskOut.mode, 'task', 'cue says task without any explicit mode');
  assert.equal(taskOut.modeSource, 'cue-task');
  assert.equal(taskOut.shownRecordIds[0], 'rec_proj_task');

  const companionOut = await ask('今晚好累，陪我聊聊渡鸦', 'r4-proj-companion');
  assert.equal(companionOut.ok, true);
  assert.equal(companionOut.mode, 'companion');
  assert.equal(companionOut.modeSource, 'cue-companion');
  assert.equal(companionOut.shownRecordIds[0], 'rec_proj_shared');

  const mixedOut = await ask('渡鸦能记多久', 'r4-proj-mixed');
  assert.equal(mixedOut.ok, true);
  assert.equal(mixedOut.mode, 'mixed');
  assert.equal(mixedOut.modeSource, 'default');

  // An explicit mode still wins over cue words (no pre-normalization bypass).
  const explicit = await ask('帮我查一下渡鸦', 'r4-proj-explicit', { mode: 'mixed' });
  assert.equal(explicit.mode, 'mixed');
  assert.equal(explicit.modeSource, 'explicit');
});

test('M15-04 projection routing: callback quota is applied to the cue-routed mode in the real runtime', async () => {
  const callbackRecord = recordRow({ id: 'rec_cb_routed' });
  const callbacks = [{ record: callbackRecord, matchedWhy: '测试 callback' }];
  const sentModes = [];
  const recallPort = {
    recall(request) {
      sentModes.push(request.mode);
      return { ok: true, hits: [], questions: [], gaps: [], files: [], errors: [] };
    },
  };
  const runtime = createProjectionRuntime({ recallPort, recordFilter: () => true });

  const taskOut = await runtime.projectForStep({
    sessionId: 'router-session',
    query: '帮我修复这个报错',
    callbacks,
    turnId: 'r4-cb-task',
  });
  assert.equal(taskOut.mode, 'task');
  assert.equal(sentModes.at(-1), 'task', 'recall receives the routed task mode, not a pre-normalized mixed');
  assert.equal(taskOut.clues.length, 0, 'task callback quota is 0');
  assert.equal(taskOut.state.callbackUsed, 0);

  const mixedOut = await runtime.projectForStep({
    sessionId: 'router-session',
    query: '渡鸦能记多久',
    callbacks,
    turnId: 'r4-cb-mixed',
  });
  assert.equal(mixedOut.mode, 'mixed');
  assert.equal(sentModes.at(-1), 'mixed');
  assert.equal(mixedOut.clues.length, 1, 'mixed callback quota is at most 1');
  assert.equal(mixedOut.state.callbackUsed, 1);

  const companionOut = await runtime.projectForStep({
    sessionId: 'router-session',
    query: '今晚好累，陪我聊聊',
    callbacks,
    turnId: 'r4-cb-companion',
  });
  assert.equal(companionOut.mode, 'companion');
  assert.equal(companionOut.clues.length, 1);
  assert.equal(companionOut.state.callbackUsed, 1);
});

// ---------------------------------------------------------------------------
// G5 F1 follow-up: evidenceIds must survive recall/read/projection hydration
// ---------------------------------------------------------------------------

function seedLinkedEvidence(repo, questionId, tag) {
  const inquiryId = `inquiry_${tag}`;
  repo.insertInquiry({
    id: inquiryId,
    questionId,
    trigger: 'manual',
    state: 'done',
    policyVersion: 'recall-router-evidence',
    startedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  });
  const evidenceId = `evidence_${tag}`;
  repo.insertEvidence({
    id: evidenceId,
    questionId,
    inquiryId,
    kind: 'web',
    url: `https://example.test/${tag}`,
    title: `fixture evidence ${tag}`,
    quote: `fixture quote ${tag}`,
    accessedAt: NOW,
    verification: 'attested_by_her',
    credibility: 0.5,
    state: 'active',
    createdAt: NOW,
    updatedAt: NOW,
  });
  return evidenceId;
}

test('M15-04 evidenceIds: recall hit/file/read and three-mode records carry the real record evidence links', (t) => {
  const { repo } = makeRepo(t);
  addRecord(repo, 'rec_ev_hydrated');
  addRecord(repo, 'rec_ev_disputed', { state: 'disputed' });
  const question = addQuestion(repo, { id: 'q_ev_hydrated' });
  const evidenceId = seedLinkedEvidence(repo, question.id, 'hydrated_1');
  assert.deepEqual(repo.linkRecordEvidence('rec_ev_hydrated', evidenceId), [evidenceId]);
  assert.deepEqual(repo.linkRecordEvidence('rec_ev_disputed', evidenceId), [evidenceId]);
  assert.equal(repo.getRecord('rec_ev_hydrated').evidenceIds, undefined, 'base row has no joined evidenceIds field');

  const recall = makeRecall(repo);
  const beforeRecords = structuredClone(repo.findRecords({}));
  const beforeEvidence = structuredClone(repo.findEvidence({}));
  const recordsByMode = {};

  for (const mode of ['companion', 'task', 'mixed']) {
    const res = ownerRecall(recall, { query: '渡鸦', mode, topK: 10 });
    assert.equal(res.ok, true);
    assert.equal(res.hits.some((hit) => hit.record.id === 'rec_ev_disputed'), false,
      'adding evidenceIds must not bypass the state filter');
    const hit = res.hits.find((item) => item.record.id === 'rec_ev_hydrated');
    assert.ok(hit, mode);
    assert.deepEqual(hit.record.evidenceIds, [evidenceId]);
    const file = res.files.find((item) => item.recordId === 'rec_ev_hydrated');
    assert.ok(file);
    assert.deepEqual(file.evidenceIds, [evidenceId]);
    recordsByMode[mode] = hit.record;

    const readOut = recall.read({ sessionId: SESSION, context: CONTEXT, id: 'rec_ev_hydrated' });
    assert.ok(readOut);
    assert.deepEqual(readOut.record.evidenceIds, [evidenceId]);
    assert.deepEqual(readOut.clue.source.evidenceIds, [evidenceId]);
    assert.deepEqual(readOut.source.evidenceIds, [evidenceId]);
  }

  assert.deepEqual(recordsByMode.companion, recordsByMode.task);
  assert.deepEqual(recordsByMode.task, recordsByMode.mixed);
  assert.deepEqual(repo.findRecords({}), beforeRecords, 'evidence hydration is read-only');
  assert.deepEqual(repo.findEvidence({}), beforeEvidence);
  assert.deepEqual(repo.listRecordEvidence('rec_ev_hydrated'), [evidenceId]);
});

test('M15-04 evidenceIds: projectForStep record clue source carries evidenceIds and handle.read record does too', async (t) => {
  const { repo } = makeRepo(t);
  const question = addQuestion(repo, { id: 'q_ev_projected' });
  addRecord(repo, 'rec_ev_projected', { fromQuestionId: question.id });
  const evidenceId = seedLinkedEvidence(repo, question.id, 'projected_1');
  repo.linkRecordEvidence('rec_ev_projected', evidenceId);

  const provider = createAssociativeMemoryProvider({ repository: repo, now: () => NOW });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(recallRouterDescriptor());
  assert.equal(handle.bindSession(SESSION, { channelId: OWNER_DESK }).ok, true);

  const out = await handle.internal.projectForStep({
    sessionId: SESSION,
    context: CONTEXT,
    query: '渡鸦',
    projection: { turnId: 'ev-projection-turn', sections: [], context: [] },
  });
  assert.equal(out.ok, true);
  const clue = out.clues.find((item) => item.kind === 'record' && item.id === 'rec_ev_projected');
  assert.ok(clue);
  assert.deepEqual(clue.source.evidenceIds, [evidenceId]);
  assert.deepEqual(clue.source.fromQuestionId, question.id);

  const readOut = handle.read({ sessionId: SESSION, context: CONTEXT, id: 'rec_ev_projected' });
  assert.ok(readOut);
  assert.deepEqual(readOut.record.evidenceIds, [evidenceId]);
});
