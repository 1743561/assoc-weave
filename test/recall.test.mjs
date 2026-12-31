import test from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import {
  createRecallService,
  extractCueTerms,
  modeAffinity,
  RECALL_CODES,
  RECALL_DEFAULT_TOP_K,
  RECALL_MAX_TOP_K,
} from '../src/services/recall-service.mjs';
import { normalizeMode } from '../src/services/projection.mjs';
import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';

const NOW = '2026-12-27T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const CONTEXT = { channelId: OWNER_DESK };
const SESSION = 'desk-1';
const RAVEN_GIST = '渡鸦能记住人脸，实验记录持续数年';
const RAVEN_WORDS = '原来能记好几年，不过实验只有 12 只鸟';
const BEE_GIST = '蜜蜂能认路，还会跳八字舞';

let recordSeq = 0;
let dnmSeq = 0;
let questionSeq = 0;
let interestSeq = 0;

function recordRow(overrides = {}) {
  recordSeq += 1;
  return {
    id: `rec_${recordSeq}`,
    kind: 'semantic',
    entry: 'curiosity',
    domain: 'world',
    gist: RAVEN_GIST,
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

function addDoNotMention(repo, overrides = {}) {
  dnmSeq += 1;
  return repo.insertDoNotMention({
    id: `dnm_${dnmSeq}`,
    scope: OWNER_DESK,
    target: { kind: 'term', ref: '渡鸦' },
    source: 'owner',
    createdAt: NOW,
    expiresAt: null,
    state: 'active',
    revokedAt: null,
    updatedAt: NOW,
    ...overrides,
  });
}

function addInterest(repo, overrides = {}) {
  interestSeq += 1;
  return repo.insertInterest({
    id: overrides.id ?? `int_${interestSeq}`,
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
  const interest = overrides.interestId
    ? repo.getInterest(overrides.interestId)
    : addInterest(repo);
  questionSeq += 1;
  return repo.insertQuestion({
    id: overrides.id ?? `q_${questionSeq}`,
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

function createHarness(t, options = {}) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  const recall = createRecallService({ store: repo, now: () => NOW, ...options });
  return { db, repo, recall };
}

function recallOwner(recall, extra = {}) {
  return recall.recall({
    sessionId: SESSION,
    context: CONTEXT,
    query: '渡鸦 能记多久',
    ...extra,
  });
}

// ---------------------------------------------------------------------------

test('recall: hits carry record + matchedWhy; files/errors map to the fish handle shape; topK is respected', (t) => {
  const { repo, recall } = createHarness(t);
  const raven = addRecord(repo, { id: 'rec_raven' });
  addRecord(repo, { id: 'rec_bee', gist: BEE_GIST, herWords: '蜜蜂怎么回家' });

  const res = recallOwner(recall, { query: '渡鸦', topK: 5 });
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assert.equal(res.hits.length, 1);
  assert.equal(res.hits[0].record.id, raven.id);
  assert.equal(typeof res.hits[0].matchedWhy, 'string');
  assert.ok(res.hits[0].matchedWhy.includes('渡鸦'));
  assert.ok(Array.isArray(res.hits[0].matchedTerms));
  assert.ok(res.hits[0].matchedTerms.includes('渡鸦'));

  assert.equal(res.files.length, 1);
  assert.equal(res.files[0].id, raven.id);
  assert.equal(res.files[0].recordId, raven.id);
  assert.equal(typeof res.files[0].content, 'string');
  assert.ok(res.files[0].content.includes(raven.id));
  assert.ok(res.files[0].content.includes('来源'));
  assert.ok(res.files[0].content.includes('不确定'));
  assert.equal(res.files[0].provider, 'associative-memory-provider');
  assert.equal(res.files[0].source, 'associative-memory-provider:recall');
  assert.equal(typeof res.files[0].entry.title, 'string');
  assert.equal(typeof res.files[0].entry.content, 'string');
  assert.equal(res.mode, 'mixed');
  assert.equal(res.topK, 5);
  assert.deepEqual(res.gaps, []);
  assert.ok(Array.isArray(res.questions));

  const limited = recallOwner(recall, { query: '渡鸦', topK: 0 });
  assert.equal(limited.ok, true);
  assert.equal(limited.hits.length, 0);
  assert.equal(limited.files.length, 0);

  const omitted = recallOwner(recall, { query: '渡鸦', topK: undefined });
  assert.equal(omitted.topK, RECALL_DEFAULT_TOP_K);
  assert.equal(recallOwner(recall, { query: '渡鸦', topK: 999 }).topK, RECALL_MAX_TOP_K);
  assert.equal(recallOwner(recall, { query: '渡鸦', topK: -3 }).topK, RECALL_DEFAULT_TOP_K);
  assert.equal(recallOwner(recall, { query: '渡鸦', topK: 'nope' }).topK, RECALL_DEFAULT_TOP_K);
});

test('recall: state / paused / scope / expiry filters are hard; records themselves are not modified', (t) => {
  const { repo, recall } = createHarness(t);
  addRecord(repo, { id: 'rec_active', state: 'active' });
  addRecord(repo, { id: 'rec_provisional', state: 'provisional' });
  for (const state of ['disputed', 'expired', 'retracted', 'forgotten', 'superseded']) {
    addRecord(repo, { id: `rec_${state}`, state });
  }
  addRecord(repo, { id: 'rec_paused', paused: true });
  addRecord(repo, { id: 'rec_other_scope', scope: 'shared' });
  addRecord(repo, { id: 'rec_expires_at', expiresAt: '2026-12-26T00:00:00.000Z' });
  addRecord(repo, { id: 'rec_valid_to', validTo: '2026-12-26T00:00:00.000Z' });
  addRecord(repo, { id: 'rec_future', validFrom: '2027-01-01T00:00:00.000Z' });

  const before = structuredClone(repo.findRecords({}));
  const res = recallOwner(recall, { query: '渡鸦', topK: 50 });
  assert.deepEqual(res.hits.map((hit) => hit.record.id).sort(), ['rec_active', 'rec_provisional']);
  assert.deepEqual(repo.findRecords({}), before, 'filtering is read-only');

  // paused is hidden but exists (not deleted); resuming makes it recallable again.
  assert.ok(repo.getRecord('rec_paused'));
  assert.equal(recall.read({ sessionId: SESSION, context: CONTEXT, id: 'rec_paused' }), null);
  repo.updateRecord('rec_paused', { paused: false });
  const after = recallOwner(recall, { query: '渡鸦', topK: 50 });
  assert.ok(after.hits.some((hit) => hit.record.id === 'rec_paused'));

  // a paused state list is also honoured through the optional pause callback.
  const pausedService = createRecallService({
    store: repo,
    now: () => NOW,
    isPaused: () => true,
  });
  const denied = recallOwner(pausedService, { query: '渡鸦' });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, RECALL_CODES.NOT_OWNER);
  assert.deepEqual(denied.hits, []);
  assert.deepEqual(denied.files, []);
  assert.deepEqual(denied.errors, ['NOT_OWNER']);
  assert.equal(pausedService.read({ sessionId: SESSION, context: CONTEXT, id: 'rec_active' }), null);

  const disabledService = createRecallService({ store: repo, now: () => NOW, isEnabled: () => false });
  assert.equal(recallOwner(disabledService, { query: '渡鸦' }).code, RECALL_CODES.NOT_OWNER);
});

test('DoNotMention: term and record targets hard-filter recall/read; revoke or expiry restores visibility', (t) => {
  const { repo, recall } = createHarness(t);
  addRecord(repo, { id: 'rec_raven', gist: RAVEN_GIST });
  addRecord(repo, { id: 'rec_bee', gist: BEE_GIST, herWords: '蜜蜂怎么回家' });

  const dnm = addDoNotMention(repo, { target: { kind: 'term', ref: '渡鸦' } });
  const filtered = recallOwner(recall, { query: '渡鸦 蜜蜂', topK: 10 });
  assert.deepEqual(filtered.hits.map((hit) => hit.record.id), ['rec_bee']);
  assert.equal(recall.read({ sessionId: SESSION, context: CONTEXT, id: 'rec_raven' }), null);
  assert.ok(repo.getRecord('rec_raven'), 'DoNotMention filters, it never deletes');

  // revoke → visible again without touching the record
  repo.updateDoNotMention(dnm.id, { state: 'revoked', revokedAt: NOW });
  const restored = recallOwner(recall, { query: '渡鸦 蜜蜂', topK: 10 });
  assert.ok(restored.hits.some((hit) => hit.record.id === 'rec_raven'));
  assert.ok(recall.read({ sessionId: SESSION, context: CONTEXT, id: 'rec_raven' }) !== null);

  // expired entry does not apply
  addDoNotMention(repo, { scope: OWNER_DESK, target: { kind: 'term', ref: '渡鸦' }, expiresAt: '2026-12-01T00:00:00.000Z' });
  assert.ok(recallOwner(recall, { query: '渡鸦' }).hits.some((hit) => hit.record.id === 'rec_raven'));

  // record target + scope not covering this session
  addDoNotMention(repo, { target: { kind: 'record', ref: 'rec_bee' } });
  assert.equal(recallOwner(recall, { query: '蜜蜂' }).hits.length, 0);
  assert.equal(recall.read({ sessionId: SESSION, context: CONTEXT, id: 'rec_bee' }), null);

  addDoNotMention(repo, { scope: 'session:another-session', target: { kind: 'record', ref: 'rec_raven' } });
  assert.ok(recallOwner(recall, { query: '渡鸦' }).hits.some((hit) => hit.record.id === 'rec_raven'));

  addDoNotMention(repo, { scope: `session:${SESSION}`, target: { kind: 'record', ref: 'rec_raven' } });
  assert.equal(recallOwner(recall, { query: '渡鸦' }).hits.length, 0);
});

test('DoNotMention applies to OpenQuestion candidates too', (t) => {
  const { repo, recall } = createHarness(t);
  addRecord(repo, { id: 'rec_raven' });
  const q = addQuestion(repo, { id: 'q_raven', text: '渡鸦能记多久', herWords: '渡鸦能记多久' });
  let res = recallOwner(recall, { query: '渡鸦' });
  assert.ok(res.questions.some((item) => item.question.id === q.id));

  addDoNotMention(repo, { target: { kind: 'term', ref: '渡鸦' } });
  res = recallOwner(recall, { query: '渡鸦' });
  assert.equal(res.questions.length, 0);
  assert.equal(res.hits.length, 0);
});

test('auth: non-owner:desk channels, missing session, failed authorize and disabled gate all return NOT_OWNER', (t) => {
  const { repo, recall } = createHarness(t);
  addRecord(repo, { id: 'rec_raven' });

  for (const channelId of ['group:g1', 'private:p1', 'session:s1', 'owner:other']) {
    const res = recall.recall({ sessionId: SESSION, context: { channelId }, query: '渡鸦' });
    assert.equal(res.ok, false, channelId);
    assert.equal(res.code, RECALL_CODES.NOT_OWNER);
    assert.deepEqual(res.hits, []);
    assert.deepEqual(res.files, []);
    assert.deepEqual(res.errors, ['NOT_OWNER']);
    assert.equal(recall.read({ sessionId: SESSION, context: { channelId }, id: 'rec_raven' }), null);
  }

  const noSession = recall.recall({ context: CONTEXT, query: '渡鸦' });
  assert.equal(noSession.code, RECALL_CODES.NOT_OWNER);

  const deniedByGate = createRecallService({
    store: repo,
    now: () => NOW,
    authorize: () => false,
  });
  assert.equal(recallOwner(deniedByGate, { query: '渡鸦' }).code, RECALL_CODES.NOT_OWNER);

  const denying = createRecallService({
    store: repo,
    now: () => NOW,
    authorize: () => ({ allowed: false, reason: 'released' }),
  });
  assert.equal(recallOwner(denying, { query: '渡鸦' }).code, RECALL_CODES.NOT_OWNER);

  // authorize is the provider's Session Gate: when it explicitly allows, the
  // internal call is accepted even without a duplicated channel check.
  const allowed = createRecallService({
    store: repo,
    now: () => NOW,
    authorize: () => ({ allowed: true }),
  });
  const ok = allowed.recall({ sessionId: SESSION, query: '渡鸦' });
  assert.equal(ok.ok, true);
  assert.equal(ok.hits.length, 1);

  // A rejected call must not even read the store.
  let reads = 0;
  const spyStore = {
    findRecords() { reads += 1; return repo.findRecords({}); },
    findDoNotMentions() { reads += 1; return repo.findDoNotMentions({}); },
    getRecord(id) { reads += 1; return repo.getRecord(id); },
    findQuestions() { reads += 1; return repo.findQuestions({}); },
    getQuestion(id) { reads += 1; return repo.getQuestion(id); },
  };
  const spy = createRecallService({ store: spyStore, now: () => NOW });
  const rejected = spy.recall({ sessionId: SESSION, context: { channelId: 'group:g1' }, query: '渡鸦' });
  assert.equal(rejected.code, 'NOT_OWNER');
  assert.equal(reads, 0);
});

test('dormant is excluded by default, but a strong cue may surface it as a low-priority candidate without changing state', (t) => {
  const { repo, recall } = createHarness(t);
  addRecord(repo, { id: 'rec_fresh', curiosityState: 'fresh' });
  addRecord(repo, { id: 'rec_cooling', curiosityState: 'cooling' });
  addRecord(repo, { id: 'rec_dormant', curiosityState: 'dormant' });

  const byDefault = recallOwner(recall, { query: '渡鸦', topK: 10 });
  assert.deepEqual(byDefault.hits.map((hit) => hit.record.id).sort(), ['rec_cooling', 'rec_fresh']);
  assert.equal(byDefault.hits.some((hit) => hit.dormant === true), false);

  const strong = recallOwner(recall, { query: '渡鸦', clues: { entities: ['渡鸦'] }, topK: 10 });
  const ids = strong.hits.map((hit) => hit.record.id);
  assert.equal(ids[ids.length - 1], 'rec_dormant');
  assert.equal(strong.hits[strong.hits.length - 1].dormant, true);
  assert.ok(strong.hits[strong.hits.length - 1].matchedWhy.includes('dormant'));

  const flagged = recallOwner(recall, { query: '渡鸦', strongCue: true, topK: 10 });
  assert.ok(flagged.hits.some((hit) => hit.record.id === 'rec_dormant'));

  for (const field of ['lastTouchedAt', 'touchCount', 'curiosityState']) {
    assert.equal(repo.getRecord('rec_dormant')[field], field === 'touchCount' ? 0 : (field === 'curiosityState' ? 'dormant' : NOW));
  }
  assert.equal(repo.findTouches({}).length, 0);
});

test('mode only changes the ordering through domain affinity; the stored records stay identical', (t) => {
  const { repo, recall } = createHarness(t);
  addRecord(repo, { id: 'rec_task', domain: 'task' });
  addRecord(repo, { id: 'rec_shared', domain: 'shared' });
  addRecord(repo, { id: 'rec_self', domain: 'self' });
  addRecord(repo, { id: 'rec_world', domain: 'world' });

  const before = JSON.stringify(repo.findRecords({}));
  const task = recallOwner(recall, { query: '渡鸦', mode: 'task', topK: 4 });
  assert.equal(task.hits[0].record.id, 'rec_task');
  assert.equal(task.mode, 'task');

  const companion = recallOwner(recall, { query: '渡鸦', mode: 'companion', topK: 4 });
  assert.equal(companion.hits[0].record.id, 'rec_shared');
  assert.equal(companion.mode, 'companion');

  assert.ok(modeAffinity('task', 'task') > modeAffinity('task', 'shared'));
  assert.ok(modeAffinity('companion', 'shared') > modeAffinity('companion', 'task'));
  assert.equal(normalizeMode('bogus'), 'mixed');
  assert.equal(normalizeMode(undefined), 'mixed');
  assert.equal(recallOwner(recall, { query: '渡鸦', mode: 'bogus' }).mode, 'mixed');

  // Same facts, same confidence/evidence fields: only order changed.
  assert.equal(JSON.stringify(repo.findRecords({})), before);
  const taskTop = task.hits[0].record;
  const companionTop = companion.hits[0].record;
  assert.equal(taskTop.state, companionTop.state);
  assert.equal(taskTop.confidence, companionTop.confidence);
  assert.equal(taskTop.validFrom, companionTop.validFrom);
});

test('acceptance: 50 recalls (incl. dormant strong-cue and read) never change lastTouchedAt / touchCount / curiosityState or any other row', (t) => {
  const { repo, recall } = createHarness(t);
  addRecord(repo, { id: 'rec_fresh', curiosityState: 'fresh' });
  addRecord(repo, { id: 'rec_cooling', curiosityState: 'cooling' });
  addRecord(repo, { id: 'rec_dormant', curiosityState: 'dormant' });
  addRecord(repo, { id: 'rec_active', state: 'active', curiosityState: 'fresh' });
  addRecord(repo, { id: 'rec_task', domain: 'task' });

  const before = structuredClone(repo.findRecords({}));
  const touchesBefore = repo.findTouches({}).length;
  const auditsBefore = repo.findAudits({}).length;
  const metaBefore = repo.listMeta();
  let sawDormant = false;

  for (let index = 0; index < 50; index += 1) {
    const mode = ['companion', 'task', 'mixed'][index % 3];
    const res = recallOwner(recall, {
      query: '渡鸦 能记多久',
      mode,
      topK: 8,
      strongCue: index % 5 === 0,
    });
    assert.equal(res.ok, true);
    assert.ok(res.hits.length >= 1);
    if (res.hits.some((hit) => hit.record.id === 'rec_dormant')) sawDormant = true;
    for (const hit of res.hits) {
      assert.equal(hit.record.lastTouchedAt, NOW);
      assert.equal(hit.record.touchCount, 0);
      const live = recall.read({ sessionId: SESSION, context: CONTEXT, id: hit.record.id });
      assert.ok(live);
    }
  }
  assert.equal(sawDormant, true, 'the 50-call loop exercised a dormant candidate too');

  assert.deepEqual(repo.findRecords({}), before);
  for (const old of before) {
    const now = repo.getRecord(old.id);
    assert.equal(now.lastTouchedAt, old.lastTouchedAt);
    assert.equal(now.touchCount, old.touchCount);
    assert.equal(now.curiosityState, old.curiosityState);
  }
  assert.equal(repo.findTouches({}).length, touchesBefore);
  assert.equal(repo.findAudits({}).length, auditsBefore);
  assert.deepEqual(repo.listMeta(), metaBefore);
});

test('questionId: cue comes from the question, gaps return gap.missing, and question candidates are ranked by the design formula', (t) => {
  const { repo, recall } = createHarness(t);
  addRecord(repo, { id: 'rec_raven' });
  const current = addQuestion(repo, {
    id: 'q_current',
    text: '渡鸦能记多久',
    herWords: '渡鸦能记多久',
    interestId: addInterest(repo).id,
  });
  const high = addQuestion(repo, {
    id: 'q_high',
    text: '渡鸦会认人吗',
    herWords: '渡鸦会认人吗',
    expectedInfoGain: 0.9,
    learnability: 0.9,
    cost: { queries: 0, fetches: 0 },
    interestId: addInterest(repo).id,
  });
  const low = addQuestion(repo, {
    id: 'q_low',
    text: '渡鸦怎么喝水',
    herWords: '渡鸦怎么喝水',
    expectedInfoGain: 0.3,
    learnability: 0.4,
    cost: { queries: 2, fetches: 3 },
    interestId: addInterest(repo).id,
  });
  addQuestion(repo, {
    id: 'q_answered',
    text: '渡鸦旧题',
    herWords: '渡鸦旧题',
    state: 'answered',
    interestId: addInterest(repo).id,
  });

  const res = recall.recall({ sessionId: SESSION, context: CONTEXT, questionId: current.id });
  assert.equal(res.ok, true);
  assert.deepEqual(res.gaps, ['渡鸦的记忆能维持多久']);
  assert.ok(res.hits.some((hit) => hit.record.id === 'rec_raven'));

  const ids = res.questions.map((item) => item.question.id);
  assert.ok(ids.includes(high.id));
  assert.ok(ids.includes(low.id));
  assert.equal(ids.includes(current.id), false, 'the current question is not its own candidate');
  assert.equal(ids.includes('q_answered'), false, 'only state=open is a candidate');
  const highItem = res.questions.find((item) => item.question.id === high.id);
  const lowItem = res.questions.find((item) => item.question.id === low.id);
  assert.ok(highItem.score > lowItem.score);
  assert.ok(ids.indexOf(high.id) < ids.indexOf(low.id));

  // No expectedInfoGain / learnability → no fabricated score (null, ranked last).
  const noEstimate = addQuestion(repo, {
    id: 'q_no_estimate',
    text: '渡鸦还有多少未知',
    herWords: '渡鸦还有多少未知',
    interestId: addInterest(repo).id,
  });
  const res2 = recall.recall({ sessionId: SESSION, context: CONTEXT, questionId: current.id });
  const noEstimateItem = res2.questions.find((item) => item.question.id === noEstimate.id);
  assert.equal(noEstimateItem.score, null);
  assert.equal(res2.questions[res2.questions.length - 1].question.id, noEstimate.id);
});

test('read: fish-shaped by-id result, same hard filters, dormant allowed, never mutates', (t) => {
  const { repo, recall } = createHarness(t);
  addRecord(repo, { id: 'rec_raven' });
  addRecord(repo, { id: 'rec_dormant', curiosityState: 'dormant' });
  const before = structuredClone(repo.findRecords({}));

  const reread = recall.read({ sessionId: SESSION, context: CONTEXT, id: 'rec_raven' });
  assert.ok(reread);
  assert.deepEqual(reread.ref, { id: 'rec_raven' });
  assert.equal(typeof reread.title, 'string');
  assert.equal(typeof reread.body, 'string');
  assert.ok(reread.body.includes('来源'));
  assert.ok(reread.body.includes('不确定'));
  assert.equal(reread.record.id, 'rec_raven');
  assert.equal(reread.source.recordId, 'rec_raven');
  assert.equal(typeof reread.uncertainty, 'string');

  assert.ok(recall.read({ sessionId: SESSION, context: CONTEXT, id: 'rec_dormant' }), 'explicit read is allowed for dormant');
  assert.equal(recall.read({ sessionId: SESSION, context: CONTEXT, id: 'missing' }), null);
  assert.equal(recall.read({ sessionId: SESSION, context: CONTEXT, id: '' }), null);

  repo.updateRecord('rec_raven', { state: 'retracted' });
  assert.equal(recall.read({ sessionId: SESSION, context: CONTEXT, id: 'rec_raven' }), null);
  repo.updateRecord('rec_raven', { state: 'provisional', paused: true });
  assert.equal(recall.read({ sessionId: SESSION, context: CONTEXT, id: 'rec_raven' }), null);
  repo.updateRecord('rec_raven', { paused: false });
  addDoNotMention(repo, { target: { kind: 'record', ref: 'rec_raven' } });
  assert.equal(recall.read({ sessionId: SESSION, context: CONTEXT, id: 'rec_raven' }), null);
});

test('empty candidates, odd input and store failures never throw and return the empty result shape', (t) => {
  const { repo, recall } = createHarness(t);
  const empty = recallOwner(recall, { query: '渡鸦' });
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.hits, []);
  assert.deepEqual(empty.files, []);
  assert.deepEqual(empty.errors, []);
  assert.deepEqual(empty.gaps, []);
  assert.deepEqual(empty.questions, []);

  const noCue = recallOwner(recall, { query: '' });
  assert.equal(noCue.ok, true);
  assert.deepEqual(noCue.hits, []);

  const nullRequest = recall.recall(null);
  assert.equal(nullRequest.ok, false);
  assert.equal(nullRequest.code, 'NOT_OWNER');
  assert.deepEqual(nullRequest.hits, []);

  const throwingStore = {
    findRecords() { throw new Error('boom'); },
    findDoNotMentions() { return []; },
    getRecord() { return null; },
    findQuestions() { return []; },
    getQuestion() { return null; },
  };
  const broken = createRecallService({ store: throwingStore, now: () => NOW });
  const failed = broken.recall({ sessionId: SESSION, context: CONTEXT, query: '渡鸦' });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'UNAVAILABLE');
  assert.deepEqual(failed.hits, []);
  assert.deepEqual(failed.files, []);
  assert.deepEqual(failed.errors, ['UNAVAILABLE']);
  assert.equal(broken.read({ sessionId: SESSION, context: CONTEXT, id: 'x' }), null);

  assert.throws(
    () => createRecallService({ store: {}, now: () => NOW }),
    (error) => error.code === 'INVALID',
  );
});

test('timeout budget returns an empty UNAVAILABLE result instead of blocking the turn', (t) => {
  const { repo } = createHarness(t);
  addRecord(repo, { id: 'rec_raven' });
  let ticks = 0;
  const slowClock = () => {
    ticks += 1;
    return ticks * 1000;
  };
  const service = createRecallService({
    store: repo,
    now: () => NOW,
    timeoutMs: 5,
    clock: slowClock,
  });
  const res = recallOwner(service, { query: '渡鸦' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'UNAVAILABLE');
  assert.deepEqual(res.hits, []);
  assert.deepEqual(res.files, []);
  assert.deepEqual(res.errors, ['UNAVAILABLE']);
  assert.ok(ticks > 0);
});

test('cue terms and timeRange: CJK bigrams + entities are used for lexical recall; timeRange only boosts', (t) => {
  const { repo, recall } = createHarness(t);
  const terms = extractCueTerms('渡鸦能记多久 raven memory');
  assert.ok(terms.some((item) => item.term === '渡鸦'));
  assert.ok(terms.some((item) => item.term === 'raven'));
  assert.ok(terms.some((item) => item.term === 'memory'));

  addRecord(repo, { id: 'rec_in_window', validFrom: '2026-12-20T00:00:00.000Z' });
  addRecord(repo, { id: 'rec_out_window', validFrom: '2026-11-01T00:00:00.000Z' });
  const ranged = recallOwner(recall, {
    query: '渡鸦',
    clues: { timeRange: { from: '2026-12-15T00:00:00.000Z', to: '2026-12-25T00:00:00.000Z' } },
    topK: 10,
  });
  assert.equal(ranged.ok, true);
  assert.equal(ranged.hits.length, 2);
  assert.equal(ranged.hits[0].record.id, 'rec_in_window');
  assert.equal(ranged.hits[0].inTimeWindow, true);
  assert.equal(ranged.hits[1].inTimeWindow, false);
});

// ---------------------------------------------------------------------------
// End-to-end wiring through the M1-03 provider handle (lazy discovery).
// ---------------------------------------------------------------------------

function wiringDescriptor(sessionId) {
  const ledger = [{ id: sessionId, context: { channelId: OWNER_DESK } }];
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:recall-wiring',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'recall-wiring-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => true,
    isPaused: () => false,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => id === sessionId,
    sessions: () => ledger,
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r-wiring' }),
    transferStatus: () => null,
    sessionContext: () => ({ channelId: OWNER_DESK }),
    beforeMemoryStep: () => ({ channelId: OWNER_DESK }),
    contextForStep: () => ({ channelId: OWNER_DESK }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
}

test('provider handle wiring: lazy discovery reaches this recall service; recall/read work and never touch', async (t) => {
  const { repo } = createHarness(t);
  addRecord(repo, { id: 'rec_wired_raven' });
  const provider = createAssociativeMemoryProvider({ repository: repo, now: () => NOW });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(wiringDescriptor('desk-wired'));

  const bound = handle.bindSession('desk-wired', {
    channelId: OWNER_DESK,
    projection: { turnId: 'turn-wired', sections: [], context: [] },
  });
  assert.equal(bound.ok, true);

  const result = await handle.recall({
    sessionId: 'desk-wired',
    context: { channelId: OWNER_DESK },
    query: '渡鸦',
    topK: 5,
  });
  assert.equal(result.ok, true);
  assert.equal(result.errors.length, 0);
  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0].record.id, 'rec_wired_raven');
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].id, 'rec_wired_raven');
  assert.equal(provider.__debug().recall.portReady, true);

  const read = await handle.read({
    sessionId: 'desk-wired',
    context: { channelId: OWNER_DESK },
    id: 'rec_wired_raven',
  });
  assert.equal(read.ref.id, 'rec_wired_raven');
  assert.equal(typeof read.body, 'string');

  assert.equal(repo.findTouches({}).length, 0);
  assert.equal(repo.getRecord('rec_wired_raven').lastTouchedAt, NOW);
  assert.equal(repo.getRecord('rec_wired_raven').touchCount, 0);
  assert.equal(repo.getRecord('rec_wired_raven').curiosityState, 'fresh');

  const denied = await handle.recall({
    sessionId: 'not-in-ledger',
    context: { channelId: OWNER_DESK },
    query: '渡鸦',
    topK: 5,
  });
  assert.equal(denied.ok, false);
  assert.deepEqual(denied.errors, ['NOT_OWNER']);
  assert.deepEqual(denied.hits, []);
});
