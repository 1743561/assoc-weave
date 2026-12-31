import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAssociationService,
  ASSOCIATION_CODES,
} from '../src/services/association-service.mjs';
import { createRecallService } from '../src/services/recall-service.mjs';
import { createWriteService } from '../src/services/write-service.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { newCuriosityRecord } from '../src/core/lifecycle.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { openDb } from '../src/storage/sqlite.mjs';

const NOW = '2027-03-01T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSION = 'desk-bh';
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

function addDnm(repo, overrides = {}) {
  return repo.insertDoNotMention({
    id: 'dnm_bh_1',
    scope: OWNER_DESK,
    target: { kind: 'record', ref: 'rec_bee' },
    source: 'owner',
    createdAt: NOW,
    expiresAt: null,
    state: 'active',
    revokedAt: null,
    updatedAt: NOW,
    ...overrides,
  });
}

function makeWorld(t) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  let seq = 0;
  const newId = (prefix) => `${prefix}_bh${++seq}`;
  const association = createAssociationService({ store: repo, now: () => NOW, newId });
  const write = createWriteService({
    store: repo,
    now: () => NOW,
    newId,
    associationService: association,
  });
  return { db, repo, association, write, newId };
}

function seedRavenBee(repo) {
  addRecord(repo, 'rec_raven', {
    gist: '渡鸦能记住人脸，实验记录持续数年',
    herWords: '渡鸦真的记得住人脸吗',
  });
  addRecord(repo, 'rec_bee', {
    gist: '蜜蜂用八字舞告诉同伴花蜜的方向',
    herWords: '蜜蜂怎么交流',
  });
  addEdge(repo, 'edge_rb', 'rec_raven', 'rec_bee', {
    why: '它们都在讲动物怎么认路',
  });
}

// ---------------------------------------------------------------------------
// BH-1: DoNotMention scope parity with recall
// ---------------------------------------------------------------------------

test('BH-M15-05-1 (medium): associate ignores a session-scoped DoNotMention that recall enforces', (t) => {
  const { repo, association } = makeWorld(t);
  seedRavenBee(repo);

  // Valid scope shape (test/recall.test.mjs:245-249 proves recall blocks this).
  addDnm(repo, { scope: `session:${SESSION}`, target: { kind: 'record', ref: 'rec_bee' } });
  // Also valid for recall: scopeApplies() accepts the prefixed channel form.
  addDnm(repo, {
    id: 'dnm_bh_2',
    scope: `channel:${OWNER_DESK}`,
    target: { kind: 'term', ref: '蜜蜂' },
  });

  const recall = createRecallService({ store: repo, now: () => NOW });
  const seen = recall.recall({
    sessionId: SESSION,
    context: { channelId: OWNER_DESK },
    query: '蜜蜂',
  });
  assert.equal(seen.ok, true);
  assert.equal(seen.hits.some((hit) => hit.record.id === 'rec_bee'), false, 'recall applies these DNMs');

  const res = association.associate({
    opKey: 'bh-dnm-assoc',
    cue: CUE,
    sessionId: SESSION,
    turnId: 't-dnm',
  });
  assert.equal(res.ok, true);
  assert.equal(
    res.candidates.some((candidate) => candidate.targetMemoryId === 'rec_bee'),
    false,
    'a session-scoped DoNotMention must block the association candidate',
  );
});

// ---------------------------------------------------------------------------
// BH-2: caller-supplied mode overrides the provider-projected turn mode
// ---------------------------------------------------------------------------

test('BH-M15-05-2 (medium): record_understanding accepts a caller mode and bypasses a task-turn quota', (t) => {
  const { repo, association } = makeWorld(t);
  seedRavenBee(repo);

  // This is exactly what handle.noteProjectedTurn -> association.beginTurn does
  // after a projectForStep with routeMode('帮我查一下渡鸦') === 'task'.
  association.beginTurn(SESSION, 'turn-task', 'task');
  const asso = association.associate({
    opKey: 'bh-mode-assoc',
    cue: CUE,
    sessionId: SESSION,
    turnId: 'turn-task',
  });
  assert.equal(asso.ok, true);
  assert.equal(asso.gate.mode, 'task');
  assert.equal(asso.gate.allowance, 0);

  const ru = association.recordUnderstanding({
    opKey: 'bh-mode-ru',
    candidateId: asso.candidates[0].id,
    herWords: '我想到以前听过这个。',
    sourceIds: ['rec_raven'],
    uncertainty: '可能只是联想。',
    claims: [],
    sessionId: SESSION,
    turnId: 'turn-task',
    mode: 'mixed', // caller-supplied: task=0 must not become mixed=1
  });
  assert.equal(ru.ok, false);
  assert.equal(ru.code, ASSOCIATION_CODES.BUDGET);
  assert.equal(association.getTurnState(SESSION).callbackUsed, 0);
});

function makeDescriptor(sessionId) {
  const ledger = [{ id: sessionId, context: { channelId: OWNER_DESK } }];
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:bh-m15-05',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'bh-owner-id',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => true,
    isPaused: () => false,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => id === sessionId,
    sessions: () => ledger,
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r-bh' }),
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

test('BH-M15-05-3 (medium): gated handle lets mode="mixed" override a projectForStep task turn', async (t) => {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  seedRavenBee(repo);
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => NOW,
    newId: (() => {
      let n = 0;
      return (prefix) => `${prefix}_bh_p${++n}`;
    })(),
    recallPort: {
      recall: () => ({ ok: true, hits: [], gaps: [], files: [], errors: [], questions: [] }),
      read: () => null,
    },
  });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(makeDescriptor(SESSION));
  const bound = handle.bindSession(SESSION, { channelId: OWNER_DESK });
  assert.equal(bound.ok, true);
  const scoped = { sessionId: SESSION, context: { channelId: OWNER_DESK } };

  const proj = await handle.internal.projectForStep({
    ...scoped,
    query: '帮我查一下渡鸦',
    projection: { turnId: 'bh-projected-task', sections: [], context: [] },
  });
  assert.equal(proj.ok, true);
  assert.equal(proj.mode, 'task');

  const asso = handle.internal.associate({
    ...scoped,
    opKey: 'bh-handle-assoc',
    cue: CUE,
  });
  assert.equal(asso.ok, true);
  assert.equal(asso.gate.mode, 'task');
  assert.equal(asso.gate.allowance, 0);

  const ru = handle.internal.record_understanding({
    ...scoped,
    opKey: 'bh-handle-ru',
    candidateId: asso.candidates[0].id,
    herWords: '我想到以前听过这个。',
    sourceIds: ['rec_raven'],
    uncertainty: '可能只是联想。',
    claims: [],
    mode: 'mixed',
  });
  assert.equal(ru.ok, false, 'task-turn quota must not be bypassed by caller-supplied mode');
  assert.equal(ru.code, ASSOCIATION_CODES.BUDGET);
  assert.equal(handle.internal.association.state(scoped).callbackUsed, 0);
});

// ---------------------------------------------------------------------------
// BH-4: a successful turnId-less projectForStep never starts a new turn
// ---------------------------------------------------------------------------

test('BH-M15-05-4 (medium): consecutive turnId-less projectForStep calls never clear association turn state', async (t) => {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  seedRavenBee(repo);
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => NOW,
    newId: (() => {
      let n = 0;
      return (prefix) => `${prefix}_bh_q${++n}`;
    })(),
    recallPort: {
      recall: () => ({ ok: true, hits: [], gaps: [], files: [], errors: [], questions: [] }),
      read: () => null,
    },
  });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(makeDescriptor(SESSION));
  assert.equal(handle.bindSession(SESSION, { channelId: OWNER_DESK }).ok, true);
  const scoped = { sessionId: SESSION, context: { channelId: OWNER_DESK } };

  // A real (loose) projection with no turnId: projectForStep succeeds, so the
  // handle calls beginTurn(sessionId, null, mode).
  const p1 = await handle.internal.projectForStep({ ...scoped, query: '渡鸦', cue: CUE });
  assert.equal(p1.ok, true);
  assert.equal(p1.turnId, null);
  const a1 = handle.internal.associate({ ...scoped, opKey: 'bh-null-assoc-1', cue: CUE });
  assert.equal(a1.ok, true);
  assert.equal(a1.candidates.length, 1);
  const r1 = handle.internal.record_understanding({
    ...scoped,
    opKey: 'bh-null-ru-1',
    candidateId: a1.candidates[0].id,
    herWords: '我想到以前听过这个。',
    sourceIds: ['rec_raven'],
    uncertainty: '可能只是联想。',
    claims: [],
  });
  assert.equal(r1.ok, true);
  assert.equal(handle.internal.association.state(scoped).callbackUsed, 1);

  // The next successful projection is a new turn (projectionRuntime replaced
  // its turn state) but associationService.beginTurn(null, ...) cannot see it.
  const p2 = await handle.internal.projectForStep({ ...scoped, query: '今晚好累，陪我聊聊' });
  assert.equal(p2.ok, true);
  assert.equal(p2.turnId, null);
  const state = handle.internal.association.state(scoped);
  assert.equal(state.candidates.length, 0, 'new turn must clear candidates');
  assert.equal(state.notes.length, 0, 'new turn must clear notes');
  assert.equal(state.callbackUsed, 0, 'new turn must reset the callback quota');
});

// ---------------------------------------------------------------------------
// BH-5: a candidate dropped by the quota gate is still usable to write a
// long-term AssociationEdge (status is never checked by write-service)
// ---------------------------------------------------------------------------

test('BH-M15-05-5 (low-medium): a quota-dropped candidate still creates a long-term AssociationEdge via appraise', (t) => {
  const { repo, association, write } = makeWorld(t);
  seedRavenBee(repo);
  const asso = association.associate({
    opKey: 'bh-dropped-assoc',
    cue: CUE,
    limit: 1,
    mode: 'task',
    sessionId: SESSION,
    turnId: 'turn-dropped',
  });
  assert.equal(asso.ok, true);
  const candidate = asso.candidates[0];
  const dropped = association.recordUnderstanding({
    opKey: 'bh-dropped-ru',
    candidateId: candidate.id,
    herWords: '被配额挡下的话。',
    sourceIds: [],
    uncertainty: '不确定。',
    claims: [],
    sessionId: SESSION,
    turnId: 'turn-dropped',
  });
  assert.equal(dropped.ok, false);
  assert.equal(dropped.code, ASSOCIATION_CODES.BUDGET);
  assert.equal(association.getCandidate(candidate.id).status, 'dropped');

  const q = write.openQuestion({
    opKey: 'bh-dropped-open',
    turnId: 'turn-dropped',
    channelId: OWNER_DESK,
    herWords: '渡鸦记住人脸多久？',
    whyInteresting: '想知道它们能记多久。',
    gap: { known: [], missing: '能记多久', guesses: [] },
    whyNow: '此刻想知道。',
  });
  assert.equal(q.ok, true);
  const beforeEdge = structuredClone(repo.getAssociationEdge('edge_rb'));
  const appraise = write.appraiseAndCommit({
    opKey: 'bh-dropped-appraise',
    questionId: q.question.id,
    herWords: '渡鸦和蜜蜂都在认路，这让我想到那条。',
    curious: true,
    decision: 'commit',
    associationCandidateId: candidate.id,
  });
  assert.equal(appraise.ok, true);
  assert.equal(
    appraise.associationApplied,
    false,
    'a candidate explicitly dropped by the gate must not create a long-term edge',
  );
  assert.deepEqual(
    repo.getAssociationEdge('edge_rb'),
    beforeEdge,
    'a dropped candidate must not strengthen the pre-existing edge either',
  );
});
