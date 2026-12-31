import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAssociationService,
  ASSOCIATION_CANDIDATE_STATUS,
  ASSOCIATION_CLAIM_LAYERS,
  ASSOCIATION_CODES,
  ASSOCIATION_RELATIONS,
} from '../src/services/association-service.mjs';
import { createWriteService } from '../src/services/write-service.mjs';
import {
  createTouchService,
  strengthenedAssociationStrength,
} from '../src/services/touch-service.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { newCuriosityRecord } from '../src/core/lifecycle.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { openDb } from '../src/storage/sqlite.mjs';

const NOW = '2027-03-01T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSION = 'desk-1';
const CUE = '渡鸦 人脸';

function addRecord(repo, id, overrides = {}) {
  const record = newCuriosityRecord({
    id,
    now: NOW,
    gist: '一条普通的记忆',
    herWords: '一句普通的话',
    ...overrides,
  });
  delete record.evidenceIds;
  return repo.insertRecord(record);
}

function addEdge(repo, id, fromRecordId, toRecordId, overrides = {}) {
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
    ...overrides,
  });
}

/** Four records with disjoint cue terms; only rec_raven matches CUE. */
function seedWorld(repo) {
  addRecord(repo, 'rec_raven', {
    gist: '渡鸦能记住人脸，实验记录持续数年',
    herWords: '渡鸦真的记得住人脸吗',
  });
  addRecord(repo, 'rec_bee', {
    gist: '蜜蜂用八字舞告诉同伴花蜜的方向',
    herWords: '蜜蜂怎么交流',
  });
  addRecord(repo, 'rec_moon', {
    gist: '潮汐受月球引力影响',
    herWords: '月亮为什么让海涨潮',
  });
  addRecord(repo, 'rec_song', {
    gist: '一首关于夏天的老歌',
    herWords: '那首歌怎么唱',
  });
}

function makeWorld(t) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  let seq = 0;
  const newId = (prefix) => `${prefix}_a${++seq}`;
  const association = createAssociationService({ store: repo, now: () => NOW, newId });
  const write = createWriteService({
    store: repo,
    now: () => NOW,
    newId,
    associationService: association,
  });
  return { db, repo, association, write, newId };
}

function scope(overrides = {}) {
  return { sessionId: SESSION, turnId: 'turn-1', ...overrides };
}

function recordUnderstandingRequest(candidateId, overrides = {}) {
  return {
    opKey: 'ru-1',
    candidateId,
    herWords: '刚才说到这个，我想到以前听过的那条。',
    sourceIds: ['rec_raven'],
    uncertainty: '只是联想，不一定是同一件事。',
    claims: [],
    ...scope(),
    ...overrides,
  };
}

function dbIdempotencyCount(db) {
  return db.prepare('SELECT COUNT(*) AS c FROM am_idempotency').get().c;
}

function openAQuestion(write, overrides = {}) {
  return write.openQuestion({
    opKey: 'q-open-1',
    turnId: 'turn-1',
    channelId: OWNER_DESK,
    herWords: '渡鸦能记住人脸多久？',
    whyInteresting: '我想知道它们能记多久',
    gap: { known: [], missing: '能记多久', guesses: [] },
    whyNow: '此刻她想知道',
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// associate: one-step, <=2, turn-scope, no persistence
// ---------------------------------------------------------------------------

test('associate: one-step edge expansion, <=2, candidate shape, no records/touch/edges/idempotency written', (t) => {
  const { db, repo, association } = makeWorld(t);
  seedWorld(repo);
  addEdge(repo, 'edge_rb', 'rec_raven', 'rec_bee', {
    relation: 'thematic',
    why: '它们都在讲动物怎么认路',
    strength: 0.6,
  });
  addEdge(repo, 'edge_rm', 'rec_raven', 'rec_moon', {
    relation: 'causal',
    why: '也许潮汐和记忆一样会起落',
    strength: 0.4,
  });
  // A two-hop edge must not be followed by the one-step expansion.
  addEdge(repo, 'edge_bs', 'rec_bee', 'rec_song', {
    relation: 'thematic',
    why: '蜜蜂和夏天的歌都在田野里',
  });

  const before = {
    records: repo.findRecords({}).length,
    edges: repo.findAssociationEdges({}).length,
    touches: repo.findTouches({}).length,
    audits: repo.findAudits({}).length,
  };
  const res = association.associate({
    opKey: 'assoc-one',
    cue: CUE,
    limit: 2,
    ...scope(),
  });

  assert.equal(res.ok, true);
  assert.equal(res.replayed, false);
  assert.equal(res.turnId, 'turn-1');
  assert.equal(res.candidates.length, 2);
  assert.deepEqual(
    res.candidates.map((candidate) => candidate.targetMemoryId).sort(),
    ['rec_bee', 'rec_moon'],
  );
  assert.equal(res.candidates.some((candidate) => candidate.targetMemoryId === 'rec_song'), false);

  for (const candidate of res.candidates) {
    assert.equal(candidate.cue, CUE);
    assert.equal(candidate.sourceMemoryId, 'rec_raven');
    assert.ok(ASSOCIATION_RELATIONS.includes(candidate.relation));
    assert.ok(typeof candidate.why === 'string' && candidate.why.length > 0);
    assert.ok(typeof candidate.score === 'number' && candidate.score >= 0 && candidate.score <= 1);
    assert.equal(candidate.status, ASSOCIATION_CANDIDATE_STATUS.SUGGESTED);
    assert.equal(candidate.expiresAt, null);
    assert.equal(candidate.turnId, 'turn-1');
    assert.equal(candidate.createdAt, NOW);
    assert.equal(candidate.updatedAt, NOW);
    assert.ok(typeof candidate.id === 'string' && candidate.id.length > 0);
  }
  const byTarget = new Map(res.candidates.map((candidate) => [candidate.targetMemoryId, candidate]));
  assert.equal(byTarget.get('rec_bee').relation, 'thematic');
  assert.equal(byTarget.get('rec_moon').relation, 'causal');
  assert.equal(byTarget.get('rec_bee').why, '它们都在讲动物怎么认路');
  assert.equal(byTarget.get('rec_bee').edgeId, 'edge_rb');

  assert.equal(res.gate.mode, 'mixed');
  assert.equal(res.gate.allowance, 1);
  assert.equal(res.gate.used, 0);
  assert.equal(res.gate.remaining, 1);

  // Turn-scope only: absolutely no canonical rows were added.
  assert.equal(repo.findRecords({}).length, before.records);
  assert.equal(repo.findAssociationEdges({}).length, before.edges);
  assert.equal(repo.findTouches({}).length, before.touches);
  assert.equal(repo.findAudits({}).length, before.audits);
  assert.equal(dbIdempotencyCount(db), 0);
  assert.equal(repo.getIdempotency('assoc-one'), null);
  for (const candidate of res.candidates) {
    assert.ok(association.getCandidate(candidate.id));
  }
});

test('associate: limit defaults to 2, honors lower values and clamps higher values to 2; invalid limit rejected', (t) => {
  const { repo, association } = makeWorld(t);
  seedWorld(repo);
  addEdge(repo, 'e_1', 'rec_raven', 'rec_bee');
  addEdge(repo, 'e_2', 'rec_raven', 'rec_moon');
  addEdge(repo, 'e_3', 'rec_raven', 'rec_song');

  const one = association.associate({
    opKey: 'limit-1', cue: CUE, limit: 1, sessionId: 's-limit-1', turnId: 't',
  });
  assert.equal(one.candidates.length, 1);

  // Default (no limit) and a too-large limit both stop at 2.
  const byDefault = association.associate({
    opKey: 'limit-default', cue: CUE, sessionId: 's-limit-2', turnId: 't',
  });
  assert.equal(byDefault.candidates.length, 2);
  const tooLarge = association.associate({
    opKey: 'limit-large', cue: CUE, limit: 10, sessionId: 's-limit-3', turnId: 't',
  });
  assert.equal(tooLarge.candidates.length, 2);

  const zero = association.associate({
    opKey: 'limit-zero', cue: CUE, limit: 0, sessionId: 's-limit-4', turnId: 't',
  });
  assert.equal(zero.ok, true);
  assert.equal(zero.candidates.length, 0);

  for (const badLimit of [-1, 1.5, '2']) {
    const bad = association.associate({
      opKey: `limit-bad-${String(badLimit)}`,
      cue: CUE,
      limit: badLimit,
      sessionId: 's-limit-bad',
      turnId: 't',
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, ASSOCIATION_CODES.INVALID);
  }
});

test('associate: same-turn dedupe, new turn clears candidates/notes, old candidate is gone', (t) => {
  const { repo, association } = makeWorld(t);
  seedWorld(repo);
  addEdge(repo, 'd_1', 'rec_raven', 'rec_bee');
  addEdge(repo, 'd_2', 'rec_raven', 'rec_moon');

  const first = association.associate({
    opKey: 'dedupe-1', cue: CUE, limit: 2, sessionId: 's-dedupe', turnId: 'turn-A',
  });
  assert.equal(first.candidates.length, 2);
  const oldIds = first.candidates.map((candidate) => candidate.id);
  const second = association.associate({
    opKey: 'dedupe-2', cue: CUE, limit: 2, sessionId: 's-dedupe', turnId: 'turn-A',
  });
  assert.equal(second.ok, true);
  assert.equal(second.candidates.length, 0, 'same turn must not offer a seen target again');
  assert.equal(association.getCandidate(oldIds[0]) !== null, true);

  const next = association.associate({
    opKey: 'dedupe-3', cue: CUE, limit: 2, sessionId: 's-dedupe', turnId: 'turn-B',
  });
  assert.equal(next.ok, true);
  assert.equal(next.candidates.length, 2, 'a new turn gets fresh candidates');
  assert.equal(next.turnId, 'turn-B');
  for (const oldId of oldIds) assert.equal(association.getCandidate(oldId), null);
  assert.equal(association.getTurnState('s-dedupe').turnId, 'turn-B');
  assert.equal(association.getTurnState('s-dedupe').notes.length, 0);
  assert.equal(association.getTurnState('s-dedupe').callbackUsed, 0);
  assert.equal(association.getTurnState('s-dedupe').candidateIds.length, 2);

  const cleared = association.beginTurn('s-dedupe', 'turn-C', 'mixed');
  assert.equal(cleared.changed, true);
  assert.equal(cleared.candidates.length, 0);
  assert.equal(cleared.notes.length, 0);
  assert.equal(cleared.callbackUsed, 0);
});

// ---------------------------------------------------------------------------
// "worth telling" gate: task allowance 0, mixed/companion allowance 1
// ---------------------------------------------------------------------------

test('"worth telling" gate: task=0 blocked, mixed=1 per turn, blocked candidate is dropped', (t) => {
  const { repo, association } = makeWorld(t);
  seedWorld(repo);
  addEdge(repo, 'g_1', 'rec_raven', 'rec_bee');
  addEdge(repo, 'g_2', 'rec_raven', 'rec_moon');

  association.beginTurn('s-task', 't1', 'task');
  const task = association.associate({
    opKey: 'gate-task', cue: CUE, limit: 2, sessionId: 's-task', turnId: 't1',
  });
  assert.equal(task.ok, true);
  assert.equal(task.gate.mode, 'task');
  assert.equal(task.gate.allowance, 0);
  assert.equal(task.gate.remaining, 0);
  assert.equal(task.candidates.length, 2);

  const blocked = association.recordUnderstanding(recordUnderstandingRequest(task.candidates[0].id, {
    opKey: 'gate-task-ru',
    sessionId: 's-task',
    turnId: 't1',
    mode: 'mixed',
  }));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, ASSOCIATION_CODES.BUDGET);
  assert.equal(blocked.reason, 'CALLBACK_QUOTA');
  assert.equal(blocked.status, ASSOCIATION_CANDIDATE_STATUS.DROPPED);
  assert.equal(association.getCandidate(task.candidates[0].id).status, 'dropped');
  assert.equal(association.getTurnState('s-task').notes.length, 0);
  assert.equal(association.getTurnState('s-task').callbackUsed, 0);

  association.beginTurn('s-mixed', 't1', 'mixed');
  const mixed = association.associate({
    opKey: 'gate-mixed', cue: CUE, limit: 2, sessionId: 's-mixed', turnId: 't1',
  });
  assert.equal(mixed.gate.allowance, 1);
  const said = association.recordUnderstanding(recordUnderstandingRequest(mixed.candidates[0].id, {
    opKey: 'gate-mixed-ru',
    sessionId: 's-mixed',
    turnId: 't1',
  }));
  assert.equal(said.ok, true);
  assert.equal(said.status, 'mentioned');
  assert.equal(association.getTurnState('s-mixed').callbackUsed, 1);

  const secondSaid = association.recordUnderstanding(recordUnderstandingRequest(mixed.candidates[1].id, {
    opKey: 'gate-mixed-ru-2',
    sessionId: 's-mixed',
    turnId: 't1',
  }));
  assert.equal(secondSaid.ok, false);
  assert.equal(secondSaid.code, ASSOCIATION_CODES.BUDGET);
  assert.equal(secondSaid.status, 'dropped');
  assert.equal(association.getCandidate(mixed.candidates[1].id).status, 'dropped');
  assert.equal(association.getTurnState('s-mixed').notes.length, 1);

  association.beginTurn('s-comp', 't1', 'companion');
  const companion = association.associate({
    opKey: 'gate-companion', cue: CUE, limit: 1, sessionId: 's-comp', turnId: 't1',
  });
  assert.equal(companion.gate.allowance, 1);
});

// ---------------------------------------------------------------------------
// record_understanding: turn-scope note / layered claims / trace only
// ---------------------------------------------------------------------------

test('record_understanding: layered claims + note + used trace stay in memory only; lookup => followed', (t) => {
  const { db, repo, association } = makeWorld(t);
  seedWorld(repo);
  addEdge(repo, 'u_1', 'rec_raven', 'rec_bee', { why: '它们都在讲动物怎么认路' });
  const asso = association.associate({
    opKey: 'ru-assoc', cue: CUE, limit: 2, ...scope(),
  });
  assert.equal(asso.ok, true);
  const candidate = asso.candidates[0];
  const before = {
    records: repo.findRecords({}).length,
    edges: repo.findAssociationEdges({}).length,
    touches: repo.findTouches({}).length,
    audits: repo.findAudits({}).length,
    idempotency: dbIdempotencyCount(db),
  };
  const req = recordUnderstandingRequest(candidate.id, {
    opKey: 'ru-note-1',
    herWords: '我记得渡鸦会认人，也刚查到蜜蜂会跳舞。',
    sourceIds: ['rec_raven', 'ev_lookup_1'],
    uncertainty: '只是把两件事放在一起想，不一定相关。',
    claims: [
      { text: '渡鸦能记住人脸', layer: 'memory', sourceIds: ['rec_raven'] },
      { text: '蜜蜂用舞蹈传递方向', layer: 'lookup', sourceIds: ['ev_lookup_1'] },
      { text: '它们都像是在用某种方式认路', layer: 'association', sourceIds: [candidate.id] },
    ],
  });
  const res = association.recordUnderstanding(req);

  assert.equal(res.ok, true);
  assert.equal(res.replayed, false);
  assert.equal(res.turnId, 'turn-1');
  assert.equal(res.status, ASSOCIATION_CANDIDATE_STATUS.FOLLOWED);
  assert.equal(res.candidateId, candidate.id);
  assert.equal(res.note.candidateId, candidate.id);
  assert.equal(res.note.turnId, 'turn-1');
  assert.equal(res.note.herWords, req.herWords);
  assert.equal(res.note.uncertainty, req.uncertainty);
  assert.deepEqual(res.note.sourceIds, ['rec_raven', 'ev_lookup_1']);
  assert.deepEqual(res.note.claims, req.claims);
  assert.equal(res.note.toldAt, NOW);
  assert.equal(res.note.createdAt, NOW);
  assert.equal(res.note.updatedAt, NOW);
  assert.ok(typeof res.note.id === 'string' && res.note.id.length > 0);
  assert.deepEqual(res.usedAssociationIds, [candidate.id]);
  assert.deepEqual(res.usedEdgeIds, [candidate.edgeId]);

  const state = association.getTurnState(SESSION);
  assert.equal(state.notes.length, 1);
  assert.equal(state.callbackUsed, 1);
  assert.equal(state.candidates.find((c) => c.id === candidate.id).status, 'followed');
  assert.deepEqual(state.usedAssociationIds, [candidate.id]);
  assert.deepEqual(state.usedEdgeIds, [candidate.edgeId]);

  assert.equal(repo.findRecords({}).length, before.records);
  assert.equal(repo.findAssociationEdges({}).length, before.edges);
  assert.equal(repo.findTouches({}).length, before.touches);
  assert.equal(repo.findAudits({}).length, before.audits);
  assert.equal(dbIdempotencyCount(db), before.idempotency);
  assert.equal(repo.getIdempotency('ru-note-1'), null);
});

test('record_understanding: claims layer and required fields are validated; invalid note writes nothing', (t) => {
  const { repo, association } = makeWorld(t);
  seedWorld(repo);
  addEdge(repo, 'v_1', 'rec_raven', 'rec_bee');
  const asso = association.associate({
    opKey: 'ru-validate-assoc', cue: CUE, limit: 1, sessionId: 's-val', turnId: 't1',
  });
  const candidateId = asso.candidates[0].id;

  const badLayer = association.recordUnderstanding(recordUnderstandingRequest(candidateId, {
    opKey: 'ru-validate-1',
    sessionId: 's-val',
    turnId: 't1',
    claims: [{ text: '这是事实', layer: 'fact', sourceIds: [] }],
  }));
  assert.equal(badLayer.ok, false);
  assert.equal(badLayer.code, ASSOCIATION_CODES.INVALID);

  const badUncertainty = association.recordUnderstanding(recordUnderstandingRequest(candidateId, {
    opKey: 'ru-validate-2',
    sessionId: 's-val',
    turnId: 't1',
    uncertainty: '   ',
  }));
  assert.equal(badUncertainty.ok, false);
  assert.equal(badUncertainty.code, ASSOCIATION_CODES.INVALID);

  const badHerWords = association.recordUnderstanding(recordUnderstandingRequest(candidateId, {
    opKey: 'ru-validate-3',
    sessionId: 's-val',
    turnId: 't1',
    herWords: '',
  }));
  assert.equal(badHerWords.ok, false);
  assert.equal(badHerWords.code, ASSOCIATION_CODES.INVALID);

  const state = association.getTurnState('s-val');
  assert.equal(state.notes.length, 0);
  assert.equal(state.callbackUsed, 0);
  assert.equal(state.candidates.find((c) => c.id === candidateId).status, 'suggested');

  // Valid claims with all three design layers are accepted (memory-only -> mentioned).
  const ok = association.recordUnderstanding(recordUnderstandingRequest(candidateId, {
    opKey: 'ru-validate-4',
    sessionId: 's-val',
    turnId: 't1',
    claims: [
      { text: 'memory 层', layer: ASSOCIATION_CLAIM_LAYERS[0], sourceIds: ['rec_raven'] },
      { text: 'association 层', layer: ASSOCIATION_CLAIM_LAYERS[2], sourceIds: [candidateId] },
    ],
  }));
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 'mentioned');
  assert.equal(ok.note.claims.length, 2);
});

test('candidate statuses: suggested → mentioned/followed/searched/dropped, dropped is terminal', (t) => {
  const { repo, association } = makeWorld(t);
  seedWorld(repo);
  addEdge(repo, 'st_1', 'rec_raven', 'rec_bee');
  addEdge(repo, 'st_2', 'rec_raven', 'rec_moon');
  addEdge(repo, 'st_3', 'rec_raven', 'rec_song');

  const a = association.associate({
    opKey: 'st-assoc-1', cue: CUE, limit: 2, sessionId: 's-status', turnId: 't1',
  });
  const first = a.candidates[0];
  assert.equal(first.status, 'suggested');
  const said = association.recordUnderstanding(recordUnderstandingRequest(first.id, {
    opKey: 'st-ru-1', sessionId: 's-status', turnId: 't1',
  }));
  assert.equal(said.status, 'mentioned');
  assert.equal(association.getCandidate(first.id).status, 'mentioned');

  const followed = association.markCandidate({
    candidateId: first.id, status: 'followed', sessionId: 's-status', turnId: 't1',
  });
  assert.equal(followed.ok, true);
  assert.equal(followed.candidate.status, 'followed');
  const searched = association.markCandidate({
    candidateId: first.id, status: 'searched', sessionId: 's-status', turnId: 't1',
  });
  assert.equal(searched.ok, true);
  assert.equal(searched.candidate.status, 'searched');
  const dropped = association.markCandidate({
    candidateId: first.id, status: 'dropped', reason: 'not_relevant', sessionId: 's-status', turnId: 't1',
  });
  assert.equal(dropped.ok, true);
  assert.equal(dropped.candidate.status, 'dropped');
  assert.equal(association.getCandidate(first.id).droppedReason, 'not_relevant');
  const illegalBack = association.markCandidate({
    candidateId: first.id, status: 'suggested', sessionId: 's-status', turnId: 't1',
  });
  assert.equal(illegalBack.ok, false);
  assert.equal(illegalBack.code, ASSOCIATION_CODES.INVALID);
  assert.equal(association.getCandidate(first.id).status, 'dropped');

  // followed directly through record_understanding (followed:true or lookup claims)
  const b = association.associate({
    opKey: 'st-assoc-2', cue: CUE, limit: 2, sessionId: 's-status-2', turnId: 't1',
  });
  const followedByNote = association.recordUnderstanding(recordUnderstandingRequest(b.candidates[0].id, {
    opKey: 'st-ru-2', sessionId: 's-status-2', turnId: 't1', followed: true,
  }));
  assert.equal(followedByNote.ok, true);
  assert.equal(followedByNote.status, 'followed');
  assert.equal(association.getCandidate(b.candidates[0].id).status, 'followed');

  const c = association.associate({
    opKey: 'st-assoc-3', cue: CUE, limit: 1, sessionId: 's-status-3', turnId: 't1',
  });
  assert.equal(c.candidates[0].status, 'suggested');
  const markedDropped = association.markCandidate({
    candidateId: c.candidates[0].id, status: 'dropped', sessionId: 's-status-3', turnId: 't1',
  });
  assert.equal(markedDropped.ok, true);
  assert.equal(markedDropped.candidate.status, 'dropped');
  const invalidStatus = association.markCandidate({
    candidateId: c.candidates[0].id, status: 'made_up', sessionId: 's-status-3', turnId: 't1',
  });
  assert.equal(invalidStatus.ok, false);
  assert.equal(invalidStatus.code, ASSOCIATION_CODES.INVALID);
});

// ---------------------------------------------------------------------------
// in-memory opKey idempotency (never touches am_idempotency)
// ---------------------------------------------------------------------------

test('associate: same opKey+payload replays in memory, changed payload is STALE', (t) => {
  const { db, repo, association } = makeWorld(t);
  seedWorld(repo);
  addEdge(repo, 'i_1', 'rec_raven', 'rec_bee');
  const request = { opKey: 'idem-assoc', cue: CUE, limit: 2, ...scope() };
  const first = association.associate(request);
  const second = association.associate(request);
  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);
  assert.deepEqual(second.candidates.map((c) => c.id), first.candidates.map((c) => c.id));
  assert.equal(association.getTurnState(SESSION).candidateIds.length, 1);

  const conflict = association.associate({ ...request, cue: '蜜蜂' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, ASSOCIATION_CODES.STALE);
  assert.equal(dbIdempotencyCount(db), 0);
});

test('record_understanding: same opKey+payload replays once; changed payload is STALE', (t) => {
  const { db, repo, association } = makeWorld(t);
  seedWorld(repo);
  addEdge(repo, 'i_2', 'rec_raven', 'rec_bee');
  const asso = association.associate({
    opKey: 'idem-ru-assoc', cue: CUE, limit: 1, ...scope(),
  });
  const request = recordUnderstandingRequest(asso.candidates[0].id, { opKey: 'idem-ru' });
  const first = association.recordUnderstanding(request);
  const second = association.recordUnderstanding(request);
  assert.equal(first.ok, true);
  assert.equal(second.replayed, true);
  assert.equal(second.note.id, first.note.id);
  assert.equal(association.getTurnState(SESSION).notes.length, 1);
  assert.equal(association.getTurnState(SESSION).callbackUsed, 1);

  const conflict = association.recordUnderstanding({ ...request, herWords: '换了一句话。' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, ASSOCIATION_CODES.STALE);
  assert.equal(dbIdempotencyCount(db), 0);
});

// ---------------------------------------------------------------------------
// write-service integration: gated appraise creates/strengthens the edge
// ---------------------------------------------------------------------------

test('gated appraise + associationCandidateId creates then strengthens AssociationEdge (why=herWords)', (t) => {
  const { repo, association, write } = makeWorld(t);
  addRecord(repo, 'rec_raven', {
    gist: '渡鸦会记住人脸，能记很多年',
    herWords: '渡鸦能记住人脸吗',
  });
  addRecord(repo, 'rec_magpie', {
    gist: '渡鸦的近亲喜鹊也认得镜子里的自己',
    herWords: '喜鹊认得自己吗',
  });
  const sessionId = 's-edge';
  const firstTurn = 't-edge-1';
  const asso = association.associate({
    opKey: 'edge-assoc', cue: '渡鸦', limit: 2, sessionId, turnId: firstTurn, mode: 'mixed',
  });
  assert.equal(asso.ok, true);
  const candidate = asso.candidates[0];
  assert.ok(candidate && candidate.sourceMemoryId && candidate.targetMemoryId);
  assert.equal(repo.findAssociationEdges({}).length, 0);

  // Only a followed candidate from this owner/session/turn may create an edge.
  const followed = association.recordUnderstanding({
    opKey: 'edge-follow-1',
    candidateId: candidate.id,
    herWords: '它们都能认出人脸，这让我想到喜鹊也认得自己。',
    sourceIds: ['rec_raven'],
    uncertainty: '只是联想，不一定相关。',
    claims: [],
    followed: true,
    sessionId,
    turnId: firstTurn,
  });
  assert.equal(followed.ok, true);
  assert.equal(followed.status, 'followed');

  const question = openAQuestion(write, { opKey: 'edge-open' });
  assert.equal(question.ok, true);
  const firstWords = '它们都能认出人脸，这让我想到喜鹊也认得自己。';
  const first = write.appraiseAndCommit({
    opKey: 'edge-appraise-1',
    questionId: question.question.id,
    herWords: firstWords,
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: '两种鸟都能认出熟面孔' },
    associationCandidateId: candidate.id,
    sessionId,
    turnId: firstTurn,
  });
  assert.equal(first.ok, true);
  assert.equal(first.associationApplied, true);
  assert.equal(first.associationCreated, true);
  const edgesAfterFirst = repo.findAssociationEdges({});
  assert.equal(edgesAfterFirst.length, 1);
  const edge = edgesAfterFirst[0];
  assert.equal(edge.id, first.associationEdgeId);
  assert.equal(edge.fromRecordId, candidate.sourceMemoryId);
  assert.equal(edge.toRecordId, candidate.targetMemoryId);
  assert.equal(edge.relation, candidate.relation);
  assert.equal(edge.why, firstWords);
  assert.equal(edge.strength, 0.5);
  assert.equal(edge.coActivationCount, 0);
  assert.equal(edge.lastActivatedAt, null);
  assert.equal(repo.findAudits({ action: 'association_edge_created' }).length, 1);

  // Consumed: the same candidate cannot be used for a second reinforce.
  const beforeReuse = structuredClone(repo.getAssociationEdge(edge.id));
  const reuse = write.appraiseAndCommit({
    opKey: 'edge-appraise-reuse',
    questionId: question.question.id,
    herWords: '同一候选不能无限加强同一条边。',
    curious: true,
    decision: 'skip',
    associationCandidateId: candidate.id,
    sessionId,
    turnId: firstTurn,
  });
  assert.equal(reuse.ok, true);
  assert.equal(reuse.associationApplied, false);
  assert.deepEqual(repo.getAssociationEdge(edge.id), beforeReuse);

  // A NEW turn gets a new followed candidate for the same triple: decision=skip
  // still strengthens it (the write gate, not decision, is what matters).
  const secondTurn = 't-edge-2';
  association.beginTurn(sessionId, secondTurn, 'mixed');
  const asso2 = association.associate({
    opKey: 'edge-assoc-2', cue: '渡鸦', limit: 2, sessionId, turnId: secondTurn,
  });
  assert.equal(asso2.ok, true);
  const candidate2 = asso2.candidates.find((item) => (
    item.sourceMemoryId === candidate.sourceMemoryId
    && item.targetMemoryId === candidate.targetMemoryId
    && item.relation === candidate.relation
  ));
  assert.ok(candidate2, 'new turn should offer the same edge candidate again');
  const followed2 = association.recordUnderstanding({
    opKey: 'edge-follow-2',
    candidateId: candidate2.id,
    herWords: '又想起这两种鸟都认得人脸。',
    sourceIds: ['rec_raven'],
    uncertainty: '只是联想。',
    claims: [],
    followed: true,
    sessionId,
    turnId: secondTurn,
  });
  assert.equal(followed2.ok, true);
  const secondWords = '我又想起喜鹊能认出镜子里的自己。';
  const second = write.appraiseAndCommit({
    opKey: 'edge-appraise-2',
    questionId: question.question.id,
    herWords: secondWords,
    curious: true,
    decision: 'skip',
    associationCandidateId: candidate2.id,
    sessionId,
    turnId: secondTurn,
  });
  assert.equal(second.ok, true);
  assert.equal(second.associationApplied, true);
  assert.equal(second.associationCreated, false);
  const strengthened = repo.getAssociationEdge(edge.id);
  assert.equal(repo.findAssociationEdges({}).length, 1);
  assert.equal(strengthened.coActivationCount, 1);
  assert.equal(strengthened.lastActivatedAt, NOW);
  assert.equal(strengthened.strength, strengthenedAssociationStrength(0.5));
  assert.equal(strengthened.why, secondWords);
  assert.equal(repo.findAudits({ action: 'association_edge_strengthened' }).length, 1);
});

test('write gate failure never creates or strengthens an edge (curious=false / blank herWords)', (t) => {
  const { repo, association, write } = makeWorld(t);
  seedWorld(repo);
  addEdge(repo, 'gf_1', 'rec_raven', 'rec_bee', { why: '原先的关联理由' });
  const asso = association.associate({
    opKey: 'gate-fail-assoc', cue: CUE, limit: 1, sessionId: 's-gf', turnId: 't-gf',
  });
  const candidate = asso.candidates[0];
  const beforeEdge = structuredClone(repo.getAssociationEdge('gf_1'));
  const question = openAQuestion(write, { opKey: 'gate-fail-open' });
  const beforeRecords = repo.findRecords({}).length;
  const followed = association.recordUnderstanding({
    opKey: 'gate-fail-follow',
    candidateId: candidate.id,
    herWords: '它们都在讲动物怎么认路。',
    sourceIds: ['rec_raven'],
    uncertainty: '只是联想。',
    claims: [],
    followed: true,
    sessionId: 's-gf',
    turnId: 't-gf',
  });
  assert.equal(followed.ok, true);

  const notCurious = write.appraiseAndCommit({
    opKey: 'gate-fail-1',
    questionId: question.question.id,
    herWords: '我只是随口说说。',
    curious: false,
    decision: 'commit',
    associationCandidateId: candidate.id,
    sessionId: 's-gf',
    turnId: 't-gf',
  });
  assert.equal(notCurious.ok, false);
  assert.equal(notCurious.code, 'NOT_CURIOUS');
  assert.deepEqual(repo.getAssociationEdge('gf_1'), beforeEdge);
  assert.equal(repo.findAssociationEdges({}).length, 1);
  assert.equal(repo.findRecords({}).length, beforeRecords);

  const noWords = write.appraiseAndCommit({
    opKey: 'gate-fail-2',
    questionId: question.question.id,
    herWords: '   ',
    curious: true,
    decision: 'commit',
    associationCandidateId: candidate.id,
    sessionId: 's-gf',
    turnId: 't-gf',
  });
  assert.equal(noWords.ok, false);
  assert.equal(noWords.code, 'NO_HER_WORDS');
  assert.deepEqual(repo.getAssociationEdge('gf_1'), beforeEdge);
  assert.equal(repo.findAssociationEdges({}).length, 1);
  assert.equal(repo.findRecords({}).length, beforeRecords);
});

test('concept-only / missing endpoints / invalid relation / unknown candidate cannot create an edge but do not block the record', (t) => {
  const { repo } = makeWorld(t);
  addRecord(repo, 'rec_raven', { gist: '渡鸦记得住人脸', herWords: '渡鸦记得住人脸吗' });
  const withStatus = (candidate) => ({ ...candidate, status: 'followed' });
  const byId = new Map([
    ['concept', withStatus({ id: 'concept', sourceMemoryId: 'rec_raven', targetMemoryId: null, targetConcept: '渡鸦', relation: 'thematic', why: 'x', cue: 'x' })],
    ['missing', withStatus({ id: 'missing', sourceMemoryId: 'rec_raven', targetMemoryId: 'rec_missing', relation: 'thematic', why: 'x', cue: 'x' })],
    ['badrel', withStatus({ id: 'badrel', sourceMemoryId: 'rec_raven', targetMemoryId: 'rec_raven', relation: 'made_up', why: 'x', cue: 'x' })],
    ['self', withStatus({ id: 'self', sourceMemoryId: 'rec_raven', targetMemoryId: 'rec_raven', relation: 'thematic', why: 'x', cue: 'x' })],
  ]);
  let seq = 0;
  const write = createWriteService({
    store: repo,
    now: () => NOW,
    newId: (prefix) => `${prefix}_stub${++seq}`,
    associationService: { getCandidate: (id) => byId.get(id) ?? null },
  });
  const question = openAQuestion(write, { opKey: 'stub-open' });
  const before = repo.findRecords({}).length;
  for (const id of ['concept', 'missing', 'badrel', 'self', 'unknown']) {
    const res = write.appraiseAndCommit({
      opKey: `stub-appraise-${id}`,
      questionId: question.question.id,
      herWords: `这一条只应写记录，不该建边（${id}）。`,
      curious: true,
      decision: 'commit',
      associationCandidateId: id,
      sessionId: 's-stub',
      turnId: 't-stub',
    });
    assert.equal(res.ok, true, id);
    assert.equal(res.associationApplied, false, id);
    assert.equal(Object.hasOwn(res, 'associationEdgeId'), false, id);
  }
  assert.equal(repo.findRecords({}).length, before + 5);
  assert.equal(repo.findAssociationEdges({}).length, 0);
});

test('candidate scope: only a followed candidate from this owner+session+turn may create an edge', (t) => {
  const { repo, association, write } = makeWorld(t);
  seedWorld(repo);
  addEdge(repo, 'scope_edge', 'rec_raven', 'rec_bee');
  const ownerA = 'scope-owner-a';
  const ownerB = 'scope-owner-b';
  const session = 'scope-session';
  const turn = 'scope-turn';

  const asso = association.associate({
    opKey: 'scope-assoc',
    cue: CUE,
    limit: 1,
    ownerId: ownerA,
    sessionId: session,
    turnId: turn,
  });
  assert.equal(asso.ok, true);
  const candidate = asso.candidates[0];
  assert.ok(candidate);
  const question = openAQuestion(write, { opKey: 'scope-open' });
  const edgeBefore = structuredClone(repo.getAssociationEdge('scope_edge'));
  const base = {
    questionId: question.question.id,
    herWords: '渡鸦和蜜蜂都在讲动物怎么认路。',
    curious: true,
    decision: 'commit',
    associationCandidateId: candidate.id,
    ownerId: ownerA,
    sessionId: session,
    turnId: turn,
  };

  // suggested (not yet followed) is rejected.
  const suggested = write.appraiseAndCommit({ ...base, opKey: 'scope-appraise-suggested' });
  assert.equal(suggested.ok, true);
  assert.equal(suggested.associationApplied, false);
  assert.deepEqual(repo.getAssociationEdge('scope_edge'), edgeBefore);

  // A different owner has independent association state (same session/turn).
  const assoB = association.associate({
    opKey: 'scope-assoc-b',
    cue: CUE,
    limit: 1,
    ownerId: ownerB,
    sessionId: session,
    turnId: turn,
  });
  assert.equal(assoB.ok, true);
  assert.notEqual(assoB.candidates[0].id, candidate.id);
  assert.equal(
    association.getCandidate(assoB.candidates[0].id, {
      ownerId: ownerA, sessionId: session, turnId: turn,
    }),
    null,
  );
  assert.ok(association.getTurnState(session, ownerA).candidates.some((c) => c.id === candidate.id));
  assert.equal(association.getTurnState(session, ownerA).candidates.some((c) => c.id === assoB.candidates[0].id), false);

  const followed = association.recordUnderstanding({
    opKey: 'scope-follow',
    candidateId: candidate.id,
    herWords: '它们都能认出人脸，所以想到一起了。',
    sourceIds: ['rec_raven'],
    uncertainty: '只是联想。',
    claims: [],
    followed: true,
    ownerId: ownerA,
    sessionId: session,
    turnId: turn,
  });
  assert.equal(followed.ok, true);
  assert.equal(followed.status, 'followed');

  const rejectedScopes = [
    ['cross-owner', { ...base, opKey: 'scope-appraise-owner', ownerId: ownerB }],
    ['wrong-session', { ...base, opKey: 'scope-appraise-session', sessionId: 'other-session' }],
    ['wrong-turn', { ...base, opKey: 'scope-appraise-turn', turnId: 'other-turn' }],
    ['forged-id', { ...base, opKey: 'scope-appraise-forged', associationCandidateId: 'forged_candidate' }],
    ['missing-session', { ...base, opKey: 'scope-appraise-no-session', sessionId: undefined }],
  ];
  for (const [label, request] of rejectedScopes) {
    const rejected = write.appraiseAndCommit(request);
    assert.equal(rejected.ok, true, label);
    assert.equal(rejected.associationApplied, false, label);
    assert.deepEqual(repo.getAssociationEdge('scope_edge'), edgeBefore, label);
  }
  const { turnId: _omittedTurn, ...withoutTurn } = base;
  const missingTurn = write.appraiseAndCommit({
    ...withoutTurn,
    opKey: 'scope-appraise-no-turn',
  });
  assert.equal(missingTurn.associationApplied, false);
  assert.deepEqual(repo.getAssociationEdge('scope_edge'), edgeBefore);

  // The correct scope succeeds once and consumes the followed candidate.
  const applied = write.appraiseAndCommit({ ...base, opKey: 'scope-appraise-valid' });
  assert.equal(applied.ok, true);
  assert.equal(applied.associationApplied, true);
  assert.equal(repo.getAssociationEdge('scope_edge').coActivationCount, 1);
  const consumed = association.getCandidate(candidate.id, {
    ownerId: ownerA, sessionId: session, turnId: turn,
  });
  assert.equal(consumed.status, 'followed');
  assert.ok(consumed.consumedAt);

  const reused = write.appraiseAndCommit({ ...base, opKey: 'scope-appraise-reuse' });
  assert.equal(reused.ok, true);
  assert.equal(reused.associationApplied, false);
  assert.equal(repo.getAssociationEdge('scope_edge').coActivationCount, 1);
});

test('candidate status: mentioned cannot create an edge; markCandidate(followed) enables it; quota-dropped cannot', (t) => {
  const { repo, association, write } = makeWorld(t);
  seedWorld(repo);
  addEdge(repo, 'm_edge', 'rec_raven', 'rec_bee');
  const owner = 'status-owner';
  const session = 's-status-scope';
  const turn = 't-status-scope';
  association.beginTurn(session, turn, 'mixed', owner);
  const asso = association.associate({
    opKey: 'status-assoc', cue: CUE, limit: 1, ownerId: owner, sessionId: session, turnId: turn,
  });
  assert.equal(asso.gate.mode, 'mixed');
  assert.equal(asso.gate.allowance, 1);
  const candidate = asso.candidates[0];
  const question = openAQuestion(write, { opKey: 'status-open' });
  const base = {
    questionId: question.question.id,
    herWords: '它们都在讲动物怎么认路。',
    curious: true,
    decision: 'commit',
    associationCandidateId: candidate.id,
    ownerId: owner,
    sessionId: session,
    turnId: turn,
  };

  const note = association.recordUnderstanding({
    opKey: 'status-ru-mentioned',
    candidateId: candidate.id,
    herWords: '我提一句，但不再追下去。',
    sourceIds: [],
    uncertainty: '不确定。',
    claims: [],
    ownerId: owner,
    sessionId: session,
    turnId: turn,
  });
  assert.equal(note.ok, true);
  assert.equal(note.status, 'mentioned');
  const edgeBefore = structuredClone(repo.getAssociationEdge('m_edge'));
  const mentioned = write.appraiseAndCommit({ ...base, opKey: 'status-appraise-mentioned' });
  assert.equal(mentioned.ok, true);
  assert.equal(mentioned.associationApplied, false);
  assert.deepEqual(repo.getAssociationEdge('m_edge'), edgeBefore);

  const advanced = association.markCandidate({
    candidateId: candidate.id,
    status: 'followed',
    ownerId: owner,
    sessionId: session,
    turnId: turn,
  });
  assert.equal(advanced.ok, true);
  assert.equal(advanced.candidate.status, 'followed');
  const applied = write.appraiseAndCommit({ ...base, opKey: 'status-appraise-followed' });
  assert.equal(applied.ok, true);
  assert.equal(applied.associationApplied, true);
  assert.equal(repo.getAssociationEdge('m_edge').coActivationCount, 1);

  // Task turn: record_understanding drops the candidate via BUDGET; even with
  // a matching scope a dropped candidate must not write an edge.
  const droppedSession = 's-status-dropped';
  const droppedTurn = 't-status-dropped';
  association.beginTurn(droppedSession, droppedTurn, 'task', owner);
  const assoDropped = association.associate({
    opKey: 'status-assoc-dropped',
    cue: CUE,
    limit: 1,
    ownerId: owner,
    sessionId: droppedSession,
    turnId: droppedTurn,
  });
  assert.equal(assoDropped.gate.mode, 'task');
  assert.equal(assoDropped.gate.allowance, 0);
  const droppedCandidate = assoDropped.candidates[0];
  const quota = association.recordUnderstanding({
    opKey: 'status-ru-dropped',
    candidateId: droppedCandidate.id,
    herWords: '这句话被配额挡住。',
    sourceIds: [],
    uncertainty: '不确定。',
    claims: [],
    ownerId: owner,
    sessionId: droppedSession,
    turnId: droppedTurn,
  });
  assert.equal(quota.ok, false);
  assert.equal(quota.code, ASSOCIATION_CODES.BUDGET);
  assert.equal(association.getCandidate(droppedCandidate.id, {
    ownerId: owner, sessionId: droppedSession, turnId: droppedTurn,
  }).status, 'dropped');

  const beforeDroppedEdge = structuredClone(repo.getAssociationEdge('m_edge'));
  const droppedAppraise = write.appraiseAndCommit({
    ...base,
    opKey: 'status-appraise-dropped',
    associationCandidateId: droppedCandidate.id,
    sessionId: droppedSession,
    turnId: droppedTurn,
  });
  assert.equal(droppedAppraise.ok, true);
  assert.equal(droppedAppraise.associationApplied, false);
  assert.deepEqual(repo.getAssociationEdge('m_edge'), beforeDroppedEdge);
});

// ---------------------------------------------------------------------------
// self_recall touch strengthens only an existing, related edge
// ---------------------------------------------------------------------------

test('self_recall touch with associationId only strengthens an existing related edge; unrelated/missing unchanged', (t) => {
  const { repo, newId } = makeWorld(t);
  addRecord(repo, 'rec_raven');
  addRecord(repo, 'rec_bee');
  addRecord(repo, 'rec_moon');
  addEdge(repo, 'edge_related', 'rec_raven', 'rec_bee', { strength: 0.5 });
  addEdge(repo, 'edge_unrelated', 'rec_bee', 'rec_moon', { strength: 0.5 });
  const touch = createTouchService({ store: repo, now: () => NOW, newId });
  const unrelatedBefore = structuredClone(repo.getAssociationEdge('edge_unrelated'));

  const applied = touch.curiosityTouch({
    opKey: 'touch-related',
    recordId: 'rec_raven',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-1',
    associationId: 'edge_related',
  });
  assert.equal(applied.applied, true);
  assert.equal(applied.associationApplied, true);
  assert.equal(repo.getAssociationEdge('edge_related').coActivationCount, 1);
  assert.equal(repo.getAssociationEdge('edge_related').strength, strengthenedAssociationStrength(0.5));

  const unrelated = touch.curiosityTouch({
    opKey: 'touch-unrelated',
    recordId: 'rec_raven',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-2',
    associationId: 'edge_unrelated',
  });
  assert.equal(unrelated.applied, true);
  assert.equal(unrelated.associationApplied, false);
  assert.deepEqual(repo.getAssociationEdge('edge_unrelated'), unrelatedBefore);

  const missing = touch.curiosityTouch({
    opKey: 'touch-missing',
    recordId: 'rec_raven',
    via: 'self_recall',
    success: true,
    sourceRef: 'turn-3',
    associationId: 'edge_does_not_exist',
  });
  assert.equal(missing.applied, true);
  assert.equal(missing.associationApplied, false);
  assert.equal(repo.findAssociationEdges({}).length, 2);
});

// ---------------------------------------------------------------------------
// provider handle internal entries (gated)
// ---------------------------------------------------------------------------

function makeDescriptor() {
  const flags = { enabled: true, paused: false };
  const ledger = [{ id: SESSION, context: { channelId: OWNER_DESK } }];
  const descriptor = {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:association-wiring',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'association-owner-id',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => flags.enabled,
    isPaused: () => flags.paused,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => id === SESSION,
    sessions: () => ledger,
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r-assoc' }),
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
  return { descriptor, flags, ledger };
}

function makeProviderWiring(t) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  let seq = 0;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => NOW,
    newId: (prefix) => `${prefix}_h${++seq}`,
    recallPort: {
      recall: () => ({ ok: true, hits: [], gaps: [], files: [], errors: [], questions: [] }),
      read: () => null,
    },
  });
  t.after(() => provider.close());
  const { descriptor } = makeDescriptor();
  const handle = provider.registerConsumer(descriptor);
  const bound = handle.bindSession(SESSION, { channelId: OWNER_DESK });
  assert.equal(bound.ok, true);
  return { db, repo, provider, handle };
}

test('provider handle: gated internal associate/record_understanding entries work and share the turn state', (t) => {
  const { repo, provider, handle } = makeProviderWiring(t);
  seedWorld(repo);
  addEdge(repo, 'h_edge_1', 'rec_raven', 'rec_bee');
  const scoped = { sessionId: SESSION, context: { channelId: OWNER_DESK } };

  assert.equal(handle.internal.association.associate, handle.internal.associate);
  assert.equal(handle.internal.association.recordUnderstanding, handle.internal.recordUnderstanding);
  assert.equal(handle.internal.association.record_understanding, handle.internal.record_understanding);

  const assoc = handle.internal.associate({
    ...scoped,
    opKey: 'h-assoc-1',
    cue: CUE,
    limit: 2,
    turnId: 'h-turn-1',
  });
  assert.equal(assoc.ok, true);
  assert.equal(assoc.candidates.length, 1);
  assert.equal(provider.manifest.tools.includes('assocmem_touch'), true);
  assert.equal(provider.manifest.tools.includes('assocmem_associate'), false);

  const stateBefore = handle.internal.association.state(scoped);
  assert.equal(stateBefore.turnId, 'h-turn-1');
  assert.equal(stateBefore.candidates.length, 1);

  const note = handle.internal.record_understanding({
    ...scoped,
    opKey: 'h-ru-1',
    candidateId: assoc.candidates[0].id,
    herWords: '我想到那一次说到渡鸦。',
    sourceIds: ['rec_raven'],
    uncertainty: '可能是同一件事。',
    claims: [{ text: '渡鸦会认人', layer: 'memory', sourceIds: ['rec_raven'] }],
    turnId: 'h-turn-1',
  });
  assert.equal(note.ok, true);
  assert.equal(note.status, 'mentioned');
  assert.equal(handle.internal.association.state(scoped).notes.length, 1);
  assert.equal(handle.internal.association.state(scoped).callbackUsed, 1);

  const denied = handle.internal.associate({
    sessionId: 'not-a-session',
    context: { channelId: OWNER_DESK },
    opKey: 'h-denied',
    cue: CUE,
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'NOT_OWNER');

  // releaseSession drops the turn-scope candidates/notes as well.
  const released = handle.releaseSession(SESSION);
  assert.equal(released.released, true);
  const rebound = handle.bindSession(SESSION, { channelId: OWNER_DESK });
  assert.equal(rebound.ok, true);
  assert.equal(handle.internal.association.state(scoped), null);
});

test('provider handle: a new projected turn clears the previous turn-scope candidates/notes', async (t) => {
  const { repo, handle } = makeProviderWiring(t);
  seedWorld(repo);
  addEdge(repo, 'h_edge_turn', 'rec_raven', 'rec_bee');
  const scoped = { sessionId: SESSION, context: { channelId: OWNER_DESK } };

  const assoc = handle.internal.associate({
    ...scoped,
    opKey: 'h-turn-old-assoc',
    cue: CUE,
    limit: 1,
    turnId: 'h-turn-old',
  });
  assert.equal(assoc.ok, true);
  assert.equal(handle.internal.association.state(scoped).candidates.length, 1);

  const out = await handle.internal.projectForStep({
    ...scoped,
    query: '渡鸦',
    projection: { turnId: 'h-projected-turn', sections: [], context: [] },
  });
  assert.equal(out.ok, true);
  assert.equal(out.turnId, 'h-projected-turn');
  const state = handle.internal.association.state(scoped);
  assert.equal(state.turnId, 'h-projected-turn');
  assert.equal(state.candidates.length, 0);
  assert.equal(state.notes.length, 0);
  assert.equal(state.callbackUsed, 0);
});

test('provider handle.write: a followed candidate resolves through the provider session/turn/owner and writes the edge', async (t) => {
  const { repo, handle } = makeProviderWiring(t);
  seedWorld(repo);
  addEdge(repo, 'hw_edge', 'rec_raven', 'rec_bee');
  const scoped = { sessionId: SESSION, context: { channelId: OWNER_DESK } };

  const proj = await handle.internal.projectForStep({
    ...scoped,
    query: '渡鸦',
    projection: { turnId: 'hw-projected-turn', sections: [], context: [] },
  });
  assert.equal(proj.ok, true);

  const assoc = handle.internal.associate({
    ...scoped,
    opKey: 'hw-assoc',
    cue: CUE,
    limit: 1,
  });
  assert.equal(assoc.ok, true);
  const candidate = assoc.candidates[0];
  assert.ok(candidate);
  const followed = handle.internal.record_understanding({
    ...scoped,
    opKey: 'hw-follow',
    candidateId: candidate.id,
    herWords: '它们都在讲动物怎么认路。',
    sourceIds: ['rec_raven'],
    uncertainty: '只是联想。',
    claims: [],
    followed: true,
  });
  assert.equal(followed.ok, true);
  assert.equal(followed.status, 'followed');

  const opened = handle.write({
    ...scoped,
    action: 'open_question',
    request: {
      opKey: 'hw-open',
      herWords: '渡鸦能记住人脸多久？',
      whyInteresting: '想知道它们能记多久',
      gap: { known: [], missing: '能记多久', guesses: [] },
      whyNow: '此刻她想知道',
    },
  });
  assert.equal(opened.ok, true);
  const edgeBefore = structuredClone(repo.getAssociationEdge('hw_edge'));
  const appraised = handle.write({
    ...scoped,
    action: 'appraise_and_commit',
    request: {
      opKey: 'hw-appraise',
      questionId: opened.questionId,
      herWords: '它们都在讲动物怎么认路，这让我想到那条。',
      curious: true,
      decision: 'commit',
      associationCandidateId: candidate.id,
    },
  });
  assert.equal(appraised.ok, true);
  assert.equal(appraised.associationApplied, true);
  assert.equal(repo.getAssociationEdge('hw_edge').why, '它们都在讲动物怎么认路，这让我想到那条。');
  assert.equal(repo.getAssociationEdge('hw_edge').coActivationCount, 1);
  assert.notDeepEqual(repo.getAssociationEdge('hw_edge'), edgeBefore);
});
