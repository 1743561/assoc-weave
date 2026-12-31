/**
 * M15-11 G5 — committed M1.5 exit e2e.
 *
 * Real file-SQLite Repository + real createAssociativeMemoryProvider/handle over a
 * fresh os.tmpdir() database (scripts/m15-exit-harness.mjs owns the temp
 * lifecycle). The descriptor is a plain contract-shaped local fake exactly
 * like the provider tests; no real DSH/fish profile is touched.
 *
 * Four committed chains share this file (one temp DB per chain):
 *
 *   #1 write -> begin_inquiry -> budgeted web search/fetch -> Evidence ->
 *      appraise/commit -> recall (3 modes) -> projection + callback quota ->
 *      touch (shown-blocked self_recall, allowed self_recall, explore) ->
 *      decay at 14d/28d -> dormant revival -> encounter spark/TTL ->
 *      DoNotMention add -> hide (read/recall/projection/callback/index/
 *      association/export) -> revoke -> restart (state survives).
 *
 *   #2 conflict -> Contradiction(open) -> resolve(superseded) -> supersede
 *      chain -> expiresAt/validTo expiry -> restore -> restart.
 *
 *   #3 sensitive appraise -> pending card -> accept -> forget/cleanup ->
 *      deletion_residual/FTS/export gone -> restart.
 *
 *   #4 a projected turn -> begin_inquiry -> record_evidence auto-registers the
 *      turn's inquiry/evidence context -> explore touch applies without a
 *      manual noteTurnContext call.
 *
 * The automatic lazy maintenance round (persisted maintenance.lazy_at
 * watermark) is exercised through ordinary owner:desk recall at 14d/28d (#1)
 * and ordinary recall expiry at 2d/3d (#2); the explicit gated maintenance
 * entry is still exercised after restart. Evidence retract belongs to another
 * lane and is not wired into this provider surface yet; the report records
 * that boundary. No case is skipped to make a gap look green.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';

import {
  CAPABILITIES_SNAPSHOT,
  MEMORY_PROTOCOL_SNAPSHOT,
  MEMORY_VERSION_SNAPSHOT,
} from '../src/contract/contract-shape.mjs';
import { DAY_MS, ENCOUNTER_TTL_MS } from '../src/core/constants.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { PROVIDER_CLUE_MARKER } from '../src/services/projection.mjs';
import {
  makeM15ExitTempDir,
  removeM15ExitTempDir,
} from '../scripts/m15-exit-harness.mjs';

const T0 = '2027-01-01T00:00:00.000Z';
const T0_MS = Date.parse(T0);
const OWNER = 'owner:desk';
const SESSION = 'desk-m15-exit';

function isoAt(offsetMs) {
  return new Date(T0_MS + offsetMs).toISOString();
}

let idSeq = 0;
function nextId(prefix) {
  idSeq += 1;
  return `${prefix}_m15e_${idSeq}`;
}

function descriptorFor(flags) {
  const ledger = [{ id: SESSION, context: { channelId: OWNER } }];
  return {
    protocol: MEMORY_PROTOCOL_SNAPSHOT,
    versionRange: MEMORY_VERSION_SNAPSHOT,
    id: 'dsh-fish:m15-exit-e2e',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'm15-exit-e2e-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => flags.enabled,
    isPaused: () => flags.paused,
    setEnabled: (value) => { flags.enabled = value === true; },
    ownsSession: (id) => ledger.some((row) => row.id === id),
    sessions: () => ledger.map((row) => ({ ...row })),
    requestConnection: () => ({ ok: true, pending: true, requestId: 'm15-exit-request' }),
    transferStatus: () => null,
    sessionContext: () => ({ channelId: OWNER }),
    beforeMemoryStep: () => ({ channelId: OWNER }),
    contextForStep: (payload) => ({
      channelId: OWNER,
      projection: payload?.projection ?? null,
    }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
}

function ownerScope() {
  return { sessionId: SESSION, context: { channelId: OWNER } };
}

/** One real Repository + real provider + contract-shaped fake descriptor. */
function openWorld(databasePath, clock, extra = {}) {
  const repo = new Repository(databasePath, { now: () => clock.now });
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => clock.now,
    newId: nextId,
    ...extra,
  });
  const flags = { enabled: true, paused: false };
  const handle = provider.registerConsumer(descriptorFor(flags));
  const bound = handle.bindSession(SESSION, { channelId: OWNER });
  assert.equal(bound.ok, true, JSON.stringify(bound));
  return { repo, provider, handle, flags };
}

function makeTempWorld(t, options = {}) {
  const { dir, databasePath } = makeM15ExitTempDir();
  const clock = { now: options.now ?? T0 };
  let world = openWorld(databasePath, clock, options.providerOptions ?? {});
  t.after(() => {
    try { world.provider.close(); } catch { /* already closed */ }
    try { world.repo.close(); } catch { /* already closed */ }
    removeM15ExitTempDir(dir);
  });
  return {
    dir,
    databasePath,
    clock,
    get world() { return world; },
    reopen(extra = {}) {
      world.provider.close();
      world.repo.close();
      world = openWorld(databasePath, clock, extra);
      return world;
    },
    setWorld(next) { world = next; },
  };
}

function writeOpen(handle, scope, { opKey, herWords, whyInteresting, gap, whyNow }) {
  const opened = handle.write({
    ...scope,
    action: 'open_question',
    request: { opKey, herWords, whyInteresting, gap, whyNow },
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  return opened;
}

function writeAppraise(handle, scope, request) {
  const out = handle.write({ ...scope, action: 'appraise_and_commit', request });
  assert.equal(out.ok, true, JSON.stringify(out));
  return out;
}

/** Seed one attested Evidence row directly into the real Repository. */
function seedEvidence(repo, questionId, tag, now) {
  const inquiryId = `inquiry_${tag}`;
  repo.insertInquiry({
    id: inquiryId,
    questionId,
    trigger: 'manual',
    state: 'done',
    policyVersion: 'm15-exit-e2e',
    startedAt: now,
    createdAt: now,
    updatedAt: now,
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
    accessedAt: now,
    verification: 'attested_by_her',
    credibility: 0.5,
    state: 'active',
    createdAt: now,
    updatedAt: now,
  });
  return evidenceId;
}

function counts(repo) {
  return {
    records: repo.findRecords({}).length,
    questions: repo.findQuestions({}).length,
    interests: repo.findInterests({}).length,
    inquiries: repo.findInquiries({}).length,
    evidence: repo.findEvidence({}).length,
    appraisals: repo.findAppraisals({}).length,
    touches: repo.findTouches({}).length,
    associations: repo.findAssociationEdges({}).length,
  };
}

// ===========================================================================
// #1 — write -> web evidence -> recall/projection -> decay -> touch ->
//      encounter -> DNM -> restart
// ===========================================================================

test('M15 exit e2e #1: write→web evidence→recall/projection→decay 14/28→touch→encounter→DNM→restart', async (t) => {
  const transportCalls = [];
  const searchTransport = (args) => {
    transportCalls.push(args);
    return {
      ok: true,
      items: [{ url: 'https://example.test/search-result', quote: 'A search snippet is not Evidence.' }],
    };
  };
  const fetchTransport = (args) => {
    transportCalls.push(args);
    const n = transportCalls.length;
    return {
      ok: true,
      text: `fetched page ${n}`,
      snapshot: { hash: `snapshot-hash-${n}`, ref: `snapshot-ref-${n}` },
    };
  };

  const temp = makeTempWorld(t, {
    providerOptions: { searchTransport, fetchTransport },
  });
  let { repo, provider, handle } = temp.world;
  const scope = ownerScope();
  assert.ok(statSync(temp.databasePath).size > 0);
  assert.equal(repo.isOpen, true);
  assert.deepEqual(provider.manifest.tools, ['assocmem_touch']);
  const sharedPolicy = provider.__debug().sharedPolicy;
  assert.equal(sharedPolicy.mode, 'owner-desk-only-fallback');
  assert.equal(sharedPolicy.sharedKnown, false);
  assert.equal(sharedPolicy.sharedAccessEnabled, false);

  // ---- 1. open_question: the only new canonical write starts here ----------
  const HER = '渡鸦真的记得住人脸吗？我想知道能记多久。';
  const GIST = '渡鸦能记住人脸，实验记录持续数年';
  const appraisalWords = '原来能记好几年，不过实验只有 12 只鸟';
  const opened = writeOpen(handle, scope, {
    opKey: 'm15e-open-1',
    herWords: HER,
    whyInteresting: '我想知道渡鸦能记多久',
    gap: { known: ['渡鸦会认人'], missing: '能记多久', guesses: ['也许几个月'] },
    whyNow: '这一轮她自己问起',
  });
  const questionId = opened.questionId;
  const interestId = opened.interestId;
  assert.equal(opened.replayed, false);
  assert.equal(opened.deduped, false);
  assert.equal(opened.question.state, 'open');
  assert.equal(opened.question.origin, 'conversation');
  assert.equal(repo.getQuestion(questionId).herWords, HER);
  assert.deepEqual(counts(repo), {
    records: 0, questions: 1, interests: 1, inquiries: 0,
    evidence: 0, appraisals: 0, touches: 0, associations: 0,
  });

  // Owner:desk gate stays in force through the real handle (group denied).
  const groupDenied = await handle.recall({
    sessionId: SESSION,
    context: { channelId: 'group:g1' },
    query: '渡鸦',
    topK: 5,
  });
  assert.equal(groupDenied.ok, false);
  assert.deepEqual(groupDenied.hits, []);
  assert.deepEqual(groupDenied.errors, ['NOT_OWNER']);

  // ---- 2. begin_inquiry: 2 search / 3 fetch budget, normalised auto trigger --
  // Round-8 review B5: every handle entry normalises a caller 'manual' claim
  // to the automatic interest-gate trigger (this is the first inquiry today).
  const begin = handle.write({
    ...scope,
    action: 'begin_inquiry',
    opKey: 'm15e-begin-1',
    questionId,
    trigger: 'manual',
  });
  assert.equal(begin.ok, true, JSON.stringify(begin));
  const inquiryId = begin.inquiryId;
  assert.equal(begin.replayed, false);
  assert.equal(begin.state, 'created');
  assert.equal(begin.trigger, 'interest-gate');
  assert.deepEqual(begin.allocated, { search: 2, fetch: 3 });
  assert.deepEqual(begin.budget, { search: 2, fetch: 3 });
  assert.deepEqual(begin.used, { search: 0, fetch: 0 });
  assert.equal(begin.inquiry.state, 'created');
  assert.equal(begin.inquiry.questionId, questionId);
  assert.equal(begin.question.state, 'in_check');
  assert.equal(repo.getQuestion(questionId).state, 'in_check');
  assert.equal(repo.getInterest(interestId).state, 'probing');
  assert.equal(repo.findInquiries({}).length, 1);

  const search1 = handle.internal.curiosity_search({
    ...scope,
    opKey: 'm15e-search-1',
    inquiryId,
    query: 'raven face recognition duration',
  });
  assert.equal(search1.ok, true, JSON.stringify(search1));
  assert.equal(search1.kind, 'search');
  assert.equal(search1.stepSeq, 1);
  assert.deepEqual(search1.used, { search: 1, fetch: 0 });
  assert.deepEqual(search1.budget, { search: 1, fetch: 3 });
  const search2 = handle.internal.curiosity_search({
    ...scope,
    opKey: 'm15e-search-2',
    inquiryId,
    query: 'raven facial recognition experiment',
  });
  assert.equal(search2.ok, true, JSON.stringify(search2));
  assert.equal(search2.stepSeq, 2);
  assert.deepEqual(search2.used, { search: 2, fetch: 0 });
  assert.deepEqual(search2.budget, { search: 0, fetch: 3 });
  const searchOver = handle.internal.curiosity_search({
    ...scope,
    opKey: 'm15e-search-over',
    inquiryId,
    query: 'raven memory over budget',
  });
  assert.equal(searchOver.ok, false);
  assert.equal(searchOver.code, 'BUDGET');
  assert.equal(searchOver.used.search, 2);
  assert.equal(transportCalls.length, 2);
  assert.deepEqual(transportCalls.map((call) => call.kind), ['web_search', 'web_search']);
  assert.equal(repo.findEvidence({}).length, 0, 'search results never become Evidence');

  const fetch1 = handle.internal.curiosity_fetch({
    ...scope,
    opKey: 'm15e-fetch-1',
    inquiryId,
    url: 'https://example.test/raven-study-1',
  });
  assert.equal(fetch1.ok, true, JSON.stringify(fetch1));
  assert.equal(fetch1.stepSeq, 3);
  assert.deepEqual(fetch1.used, { search: 2, fetch: 1 });
  assert.deepEqual(fetch1.budget, { search: 0, fetch: 2 });
  assert.match(fetch1.step.snapshotHash, /^snapshot-hash-/);
  assert.match(fetch1.step.snapshotRef, /^snapshot-ref-/);
  assert.equal(typeof fetch1.step.snapshotProof, 'string');
  const fetch2 = handle.internal.curiosity_fetch({
    ...scope, opKey: 'm15e-fetch-2', inquiryId,
    url: 'https://example.test/raven-study-2',
  });
  const fetch3 = handle.internal.curiosity_fetch({
    ...scope, opKey: 'm15e-fetch-3', inquiryId,
    url: 'https://example.test/raven-study-3',
  });
  assert.equal(fetch2.ok, true);
  assert.equal(fetch3.ok, true);
  assert.deepEqual(fetch3.used, { search: 2, fetch: 3 });
  assert.deepEqual(fetch3.budget, { search: 0, fetch: 0 });
  const fetchOver = handle.internal.curiosity_fetch({
    ...scope, opKey: 'm15e-fetch-over', inquiryId,
    url: 'https://example.test/raven-study-4',
  });
  assert.equal(fetchOver.ok, false);
  assert.equal(fetchOver.code, 'BUDGET');
  assert.equal(fetchOver.used.fetch, 3);
  assert.equal(transportCalls.length, 5);
  assert.deepEqual(
    transportCalls.map((call) => call.kind),
    ['web_search', 'web_search', 'web_fetch', 'web_fetch', 'web_fetch'],
  );

  // ---- 3. record_evidence: server-decided snapshot_verified ----------------
  const evidenceOut = handle.internal.record_evidence({
    ...scope,
    opKey: 'm15e-evidence-1',
    inquiryId,
    questionId,
    kind: 'web',
    url: 'https://example.test/raven-study-1',
    title: 'Raven memory study',
    quote: 'Ravens remember human faces for several years.',
    accessedAt: T0,
    credibility: 0.7,
    verification: 'snapshot_verified',
  });
  assert.equal(evidenceOut.ok, true, JSON.stringify(evidenceOut));
  assert.equal(evidenceOut.accepted, true);
  assert.equal(evidenceOut.replayed, false);
  const evidenceId = evidenceOut.evidenceId;
  const evidenceRow = repo.getEvidence(evidenceId);
  assert.equal(evidenceRow.questionId, questionId);
  assert.equal(evidenceRow.inquiryId, inquiryId);
  assert.equal(evidenceRow.kind, 'web');
  assert.equal(evidenceRow.verification, 'snapshot_verified');
  assert.equal(evidenceRow.snapshotHash, fetch1.step.snapshotHash);
  assert.equal(evidenceRow.snapshotRef, fetch1.step.snapshotRef);
  assert.equal(evidenceRow.credibility, 0.7);
  assert.equal(evidenceRow.state, 'active');
  assert.deepEqual(repo.listEvidenceForQuestion(questionId).map((row) => row.id), [evidenceId]);
  assert.equal(repo.findEvidence({}).length, 1);

  // ---- 4. appraise_and_commit: gate-passed record links the evidence --------
  const appraisalRequest = {
    opKey: 'm15e-appraise-1',
    questionId,
    inquiryId,
    herWords: appraisalWords,
    curious: true,
    decision: 'commit',
    scores: { useful: 0.9, interesting: 0.8 },
    candidate: { kind: 'semantic', gist: GIST },
  };
  const appraised = writeAppraise(handle, scope, appraisalRequest);
  const recordId = appraised.recordId;
  assert.equal(appraised.replayed, false);
  assert.equal(appraised.entry, 'curiosity');
  assert.equal(appraised.questionId, questionId);
  assert.equal(appraised.appraisalId, appraised.appraisal.id);
  assert.equal(appraised.appraisal.inquiryId, inquiryId);
  assert.equal(appraised.appraisal.confidenceAfter, 0.5);
  assert.equal(appraised.appraisal.curious, true);
  assert.equal(appraised.appraisal.decision, 'commit');
  assert.equal(appraised.record.id, recordId);
  assert.equal(appraised.record.gist, GIST);
  assert.equal(appraised.record.herWords, appraisalWords);
  assert.equal(appraised.record.fromQuestionId, questionId);
  assert.equal(appraised.record.confidence, 0.5);
  assert.equal(appraised.record.state, 'provisional');
  assert.equal(appraised.record.curiosityState, 'fresh');
  assert.equal(appraised.record.touchCount, 0);
  assert.equal(appraised.record.lastTouchedAt, T0);
  assert.equal(appraised.record.scope, OWNER);
  assert.deepEqual(appraised.record.evidenceIds, [evidenceId]);
  assert.deepEqual(repo.listRecordEvidence(recordId), [evidenceId]);
  assert.equal(repo.findRecords({}).length, 1);
  assert.equal(repo.findAppraisals({}).length, 1);

  // Same opKey/payload is a true replay: no second record/appraisal/evidence link.
  const appraiseReplay = handle.write({
    ...scope, action: 'appraise_and_commit', request: { ...appraisalRequest },
  });
  assert.equal(appraiseReplay.ok, true, JSON.stringify(appraiseReplay));
  assert.equal(appraiseReplay.replayed, true);
  assert.equal(appraiseReplay.recordId, recordId);
  assert.equal(appraiseReplay.appraisalId, appraised.appraisalId);
  assert.deepEqual(appraiseReplay.record.evidenceIds, [evidenceId]);
  assert.equal(repo.findRecords({}).length, 1);
  assert.equal(repo.findAppraisals({}).length, 1);

  // The derived index contains the committed record (post-commit catch-up).
  await handle.internal.index.whenIdle();
  const indexHit = handle.internal.index.search({ ...scope, cue: '渡鸦 人脸' });
  assert.equal(indexHit.ok, true, JSON.stringify(indexHit));
  assert.ok(indexHit.hits.some((hit) => hit.recordId === recordId));

  // ---- 5. recall: hit/file + three modes return the same fact ---------------
  const recalled = await handle.recall({ ...scope, query: '渡鸦 人脸 记忆', topK: 5 });
  assert.equal(recalled.ok, true);
  assert.deepEqual(recalled.errors, []);
  const hit = recalled.hits.find((entry) => entry.record.id === recordId);
  assert.ok(hit);
  assert.equal(hit.record.gist, GIST);
  assert.equal(hit.record.confidence, 0.5);
  assert.equal(hit.record.validFrom, T0);
  assert.equal(hit.record.state, 'provisional');
  assert.ok(hit.matchedTerms.includes('渡鸦'));
  assert.ok(hit.matchedTerms.includes('人脸'));
  assert.ok(typeof hit.matchedWhy === 'string' && hit.matchedWhy.includes('渡鸦'));
  assert.ok(recalled.files.some((file) => file.id === recordId && file.recordId === recordId));
  const readOut = handle.read({ ...scope, id: recordId });
  assert.ok(readOut);
  assert.equal(readOut.ref.id, recordId);
  assert.equal(readOut.record.id, recordId);

  const beforeModes = structuredClone(repo.findRecords({}));
  const evidenceCount = repo.findEvidence({}).length;
  const recordsByMode = {};
  for (const mode of ['companion', 'task', 'mixed']) {
    const byMode = await handle.recall({
      ...scope, query: '渡鸦 人脸 记忆', topK: 5, mode,
    });
    assert.equal(byMode.ok, true, mode);
    assert.equal(byMode.mode, mode);
    assert.equal(byMode.modeSource, 'explicit');
    const modeHit = byMode.hits.find((entry) => entry.record.id === recordId);
    assert.ok(modeHit, mode);
    assert.equal(modeHit.record.confidence, 0.5);
    assert.equal(modeHit.record.validFrom, T0);
    assert.equal(modeHit.record.state, 'provisional');
    assert.equal(modeHit.record.fromQuestionId, questionId);
    recordsByMode[mode] = modeHit.record;
    assert.deepEqual(repo.listRecordEvidence(recordId), [evidenceId]);
    assert.equal(repo.findEvidence({}).length, evidenceCount);
  }
  assert.deepEqual(recordsByMode.companion, recordsByMode.task);
  assert.deepEqual(recordsByMode.task, recordsByMode.mixed);
  assert.deepEqual(repo.findRecords({}), beforeModes, 'three modes changed no record');

  const clueByMode = {};
  for (const mode of ['companion', 'task', 'mixed']) {
    const turnId = `m15e-mode-${mode}`;
    const projectedMode = await handle.internal.projectForStep({
      ...scope,
      query: '渡鸦 人脸 记忆',
      mode,
      turnId,
      projection: { turnId, sections: [], context: [] },
    });
    assert.equal(projectedMode.ok, true, mode);
    assert.equal(projectedMode.mode, mode);
    assert.equal(projectedMode.modeSource, 'explicit');
    const recordClue = projectedMode.clues.find(
      (clue) => clue.kind === 'record' && clue.id === recordId,
    );
    assert.ok(recordClue, mode);
    assert.equal(recordClue.confidence, 0.5);
    assert.equal(recordClue.state, 'provisional');
    assert.equal(recordClue.domain, 'world');
    assert.equal(recordClue.source.fromQuestionId, questionId);
    clueByMode[mode] = {
      confidence: recordClue.confidence,
      state: recordClue.state,
      domain: recordClue.domain,
      fromQuestionId: recordClue.source.fromQuestionId,
    };
    assert.ok(projectedMode.text.startsWith(PROVIDER_CLUE_MARKER));
    assert.deepEqual(projectedMode.errors, []);
  }
  assert.deepEqual(clueByMode.companion, clueByMode.task);
  assert.deepEqual(clueByMode.task, clueByMode.mixed);
  assert.deepEqual(repo.findRecords({}), beforeModes, 'projection is read-only');
  assert.equal(repo.findTouches({}).length, 0, 'injection never touches');

  // ---- 6. callback quota: task 0, companion/mixed at most 1 ----------------
  const callbackRecord = repo.getRecord(recordId);
  const callbackInput = [{ record: callbackRecord, matchedWhy: '测试 callback' }];
  const taskCallbackTurn = 'm15e-cb-task';
  const taskCallback = await handle.internal.projectForStep({
    ...scope,
    query: 'zzzz-no-hit-cue',
    mode: 'task',
    turnId: taskCallbackTurn,
    projection: { turnId: taskCallbackTurn, sections: [], context: [] },
    callbacks: callbackInput,
  });
  assert.equal(taskCallback.ok, true);
  assert.equal(taskCallback.mode, 'task');
  assert.equal(taskCallback.clues.some((clue) => clue.kind === 'callback'), false);
  assert.equal(taskCallback.state.callbackUsed, 0);
  assert.equal(taskCallback.shownRecordIds.includes(recordId), false);

  const mixedCallbackTurn = 'm15e-cb-mixed';
  const mixedCallback = await handle.internal.projectForStep({
    ...scope,
    query: 'zzzz-no-hit-cue',
    mode: 'mixed',
    turnId: mixedCallbackTurn,
    projection: { turnId: mixedCallbackTurn, sections: [], context: [] },
    callbacks: [...callbackInput, ...callbackInput],
  });
  assert.equal(mixedCallback.ok, true);
  assert.equal(mixedCallback.mode, 'mixed');
  const mixedCallbacks = mixedCallback.clues.filter((clue) => clue.kind === 'callback');
  assert.equal(mixedCallbacks.length, 1);
  assert.equal(mixedCallbacks[0].id, recordId);
  assert.equal(mixedCallback.state.callbackUsed, 1);
  assert.equal(mixedCallback.shownRecordIds.includes(recordId), true);

  const mixedAgain = await handle.internal.projectForStep({
    ...scope,
    query: 'zzzz-no-hit-cue',
    mode: 'mixed',
    turnId: mixedCallbackTurn,
    projection: { turnId: mixedCallbackTurn, sections: [], context: [] },
    callbacks: callbackInput,
  });
  assert.equal(mixedAgain.ok, true);
  assert.equal(mixedAgain.clues.filter((clue) => clue.kind === 'callback').length, 0);
  assert.equal(mixedAgain.state.callbackUsed, 1);

  const companionTurn = 'm15e-cb-companion';
  const companionCallback = await handle.internal.projectForStep({
    ...scope,
    query: 'zzzz-no-hit-cue',
    mode: 'companion',
    turnId: companionTurn,
    projection: { turnId: companionTurn, sections: [], context: [] },
    callbacks: callbackInput,
  });
  assert.equal(companionCallback.ok, true);
  assert.equal(companionCallback.mode, 'companion');
  assert.equal(
    companionCallback.clues.filter((clue) => clue.kind === 'callback' && clue.id === recordId).length,
    1,
  );
  assert.equal(companionCallback.state.callbackUsed, 1);

  // ---- 7. projection shows the record; shown self_recall is refused ---------
  const showTurn = 'm15e-t-show';
  const shown = await handle.internal.projectForStep({
    ...scope,
    query: '渡鸦 人脸 记忆',
    turnId: showTurn,
    projection: { turnId: showTurn, sections: [], context: [] },
  });
  assert.equal(shown.ok, true);
  assert.equal(shown.turnId, showTurn);
  assert.equal(shown.shownRecordIds.includes(recordId), true);
  const shownClue = shown.clues.find((clue) => clue.kind === 'record' && clue.id === recordId);
  assert.ok(shownClue);
  assert.equal(shownClue.source.recordId, recordId);
  assert.equal(shownClue.source.fromQuestionId, questionId);
  assert.ok(shown.text.startsWith(PROVIDER_CLUE_MARKER));
  assert.ok(shown.text.includes(GIST));
  assert.ok(shown.text.includes('来源：记忆记录 ' + recordId));
  assert.deepEqual(shown.errors, []);

  const beforeShownTouch = structuredClone(repo.getRecord(recordId));
  const blockedTouch = handle.internal.curiosity_touch({
    ...scope,
    recordId,
    via: 'self_recall',
    success: true,
    sourceRef: `turn:${showTurn}`,
    attemptId: 'm15e-touch-blocked',
  });
  assert.equal(blockedTouch.ok, true, JSON.stringify(blockedTouch));
  assert.equal(blockedTouch.applied, false);
  assert.equal(blockedTouch.code, 'INJECTED_THIS_TURN');
  assert.equal(blockedTouch.touchCount, 0);
  assert.deepEqual(repo.getRecord(recordId), beforeShownTouch);
  assert.equal(repo.findTouches({}).length, 0);

  // A new turn with no shown hit resets the shown list and allows self_recall.
  const resetTurn = 'm15e-t-reset';
  const reset = await handle.internal.projectForStep({
    ...scope,
    query: 'zzzz-no-hit-cue',
    mode: 'mixed',
    turnId: resetTurn,
    projection: { turnId: resetTurn, sections: [], context: [] },
  });
  assert.equal(reset.ok, true);
  assert.equal(reset.shownRecordIds.includes(recordId), false);

  const selfTouch = handle.internal.curiosity_touch({
    ...scope,
    recordId,
    via: 'self_recall',
    success: true,
    sourceRef: `turn:${resetTurn}`,
    attemptId: 'm15e-touch-self-1',
  });
  assert.equal(selfTouch.ok, true, JSON.stringify(selfTouch));
  assert.equal(selfTouch.applied, true);
  assert.equal(selfTouch.attestation, 'self_report');
  assert.equal(selfTouch.curiosityState, 'fresh');
  assert.equal(selfTouch.touchCount, 1);
  assert.equal(selfTouch.lastTouchedAt, T0);
  assert.deepEqual(selfTouch.touchKinds, ['self_recall']);
  assert.equal(selfTouch.replayed, false);
  const touchesAfterSelf = repo.findTouches({ recordId });
  assert.equal(touchesAfterSelf.length, 1);
  assert.equal(touchesAfterSelf[0].via, 'self_recall');
  assert.equal(touchesAfterSelf[0].success, true);
  assert.equal(touchesAfterSelf[0].sourceRef, `turn:${resetTurn}`);
  assert.equal(repo.getRecord(recordId).touchCount, 1);

  const selfReplay = handle.internal.curiosity_touch({
    ...scope,
    recordId,
    via: 'self_recall',
    success: true,
    sourceRef: `turn:${resetTurn}`,
    attemptId: 'm15e-touch-self-1',
  });
  assert.equal(selfReplay.replayed, true);
  assert.equal(selfReplay.touchCount, 1);
  assert.equal(repo.findTouches({ recordId }).length, 1);
  assert.equal(repo.getRecord(recordId).touchCount, 1);

  // ---- 8. explore: rejected without real turn context, allowed with it ------
  const exploreTurn = 'm15e-t-explore';
  const exploreProjection = await handle.internal.projectForStep({
    ...scope,
    query: '渡鸦 人脸 记忆',
    turnId: exploreTurn,
    projection: { turnId: exploreTurn, sections: [], context: [] },
  });
  assert.equal(exploreProjection.ok, true);
  assert.equal(exploreProjection.shownRecordIds.includes(recordId), true);

  const exploreDenied = handle.internal.curiosity_touch({
    ...scope,
    recordId,
    via: 'explore',
    success: true,
    sourceRef: 'inquiry:m15e',
    inquiryId,
    evidenceId,
    attemptId: 'm15e-touch-explore-denied',
  });
  assert.equal(exploreDenied.ok, true, JSON.stringify(exploreDenied));
  assert.equal(exploreDenied.applied, false);
  assert.equal(exploreDenied.code, 'INQUIRY_NOT_IN_CONTEXT');
  assert.equal(repo.getRecord(recordId).touchCount, 1);
  assert.equal(repo.findTouches({ recordId }).length, 1);

  // The explicit gated noteTurnContext seam is exercised here. Test #4 covers
  // the automatic begin_inquiry/record_evidence -> turn-context wiring.
  const noted = handle.internal.noteTurnContext({
    ...scope,
    turnId: exploreTurn,
    inquiryIds: [inquiryId],
    evidenceIds: [evidenceId],
  });
  assert.equal(noted.ok, true, JSON.stringify(noted));
  assert.deepEqual(noted.inquiryIds, [inquiryId]);
  assert.deepEqual(noted.evidenceIds, [evidenceId]);
  const turnContext = handle.internal.getTurnContext({ ...scope, turnId: exploreTurn });
  assert.deepEqual(turnContext.inquiryIds, [inquiryId]);
  assert.deepEqual(turnContext.evidenceIds, [evidenceId]);

  const exploreTouch = handle.internal.curiosity_touch({
    ...scope,
    recordId,
    via: 'explore',
    success: true,
    sourceRef: 'inquiry:m15e',
    inquiryId,
    evidenceId,
    attemptId: 'm15e-touch-explore-1',
  });
  assert.equal(exploreTouch.ok, true, JSON.stringify(exploreTouch));
  assert.equal(exploreTouch.applied, true);
  assert.equal(exploreTouch.attestation, 'instrumented');
  assert.equal(exploreTouch.touchCount, 2);
  assert.equal(exploreTouch.lastTouchedAt, T0);
  assert.deepEqual(exploreTouch.touchKinds, ['self_recall', 'explore']);
  assert.equal(repo.findTouches({ recordId }).length, 2);
  assert.equal(repo.findTouches({ recordId })[1].inquiryId, inquiryId);
  assert.equal(repo.findTouches({ recordId })[1].evidenceId, evidenceId);
  const beforeDecay = structuredClone(repo.getRecord(recordId));
  assert.equal(beforeDecay.touchCount, 2);
  assert.deepEqual(repo.listRecordEvidence(recordId), [evidenceId]);
  assert.equal(beforeDecay.confidence, 0.5);

  // ---- 9. decay 14d -> cooling, 28d -> dormant on the NEXT owner:desk recall -
  // G1 auto lazy round: a normal recall (not an explicit maintenance call)
  // reaches the provider's watermark-throttled maintenance batch. The
  // persisted maintenance.lazy_at watermark proves that round actually ran.
  assert.equal(repo.getMeta('maintenance.lazy_at'), T0);
  temp.clock.now = isoAt(14 * DAY_MS);
  const recallAt14 = await handle.recall({ ...scope, query: '渡鸦 人脸 记忆', topK: 5 });
  assert.equal(recallAt14.ok, true);
  assert.equal(repo.getMeta('maintenance.lazy_at'), temp.clock.now);
  const at14 = repo.getRecord(recordId);
  assert.equal(at14.curiosityState, 'cooling');
  assert.equal(at14.confidence, beforeDecay.confidence);
  assert.equal(at14.state, 'provisional');
  assert.equal(at14.touchCount, 2);
  assert.equal(at14.lastTouchedAt, beforeDecay.lastTouchedAt);
  assert.equal(at14.herWords, beforeDecay.herWords);
  assert.equal(at14.gist, beforeDecay.gist);
  assert.deepEqual(repo.listRecordEvidence(recordId), [evidenceId]);

  temp.clock.now = isoAt(28 * DAY_MS);
  const recallAt28 = await handle.recall({ ...scope, query: '渡鸦 人脸 记忆', topK: 5 });
  assert.equal(recallAt28.ok, true);
  assert.equal(repo.getMeta('maintenance.lazy_at'), temp.clock.now);
  const at28 = repo.getRecord(recordId);
  assert.equal(at28.curiosityState, 'dormant');
  assert.equal(at28.confidence, beforeDecay.confidence);
  assert.equal(at28.state, 'provisional');
  assert.equal(at28.touchCount, 2);
  assert.equal(at28.lastTouchedAt, beforeDecay.lastTouchedAt);
  assert.deepEqual(repo.listRecordEvidence(recordId), [evidenceId]);

  // Dormant is not an ordinary recall hit; a strong cue may surface it read-only.
  const dormantRecall = await handle.recall({ ...scope, query: '渡鸦 人脸 记忆', topK: 5 });
  assert.equal(dormantRecall.hits.some((entry) => entry.record.id === recordId), false);
  const strongRecall = await handle.recall({
    ...scope, query: '渡鸦 人脸 记忆', topK: 5, strongCue: true,
  });
  const dormantHit = strongRecall.hits.find((entry) => entry.record.id === recordId);
  assert.ok(dormantHit);
  assert.equal(dormantHit.dormant, true);
  assert.equal(repo.getRecord(recordId).curiosityState, 'dormant');

  // An explicit successful touch revives it (fresh) at the new provider now.
  const reviveTurn = 'm15e-t-revive';
  const reviveProjection = await handle.internal.projectForStep({
    ...scope,
    query: '渡鸦 人脸 记忆',
    mode: 'mixed',
    turnId: reviveTurn,
    projection: { turnId: reviveTurn, sections: [], context: [] },
  });
  assert.equal(reviveProjection.ok, true);
  assert.equal(reviveProjection.shownRecordIds.includes(recordId), false);
  const reviveTouch = handle.internal.curiosity_touch({
    ...scope,
    recordId,
    via: 'self_recall',
    success: true,
    sourceRef: `turn:${reviveTurn}`,
    attemptId: 'm15e-touch-revive-1',
  });
  assert.equal(reviveTouch.ok, true, JSON.stringify(reviveTouch));
  assert.equal(reviveTouch.applied, true);
  assert.equal(reviveTouch.curiosityState, 'fresh');
  assert.equal(reviveTouch.touchCount, 3);
  assert.equal(reviveTouch.lastTouchedAt, isoAt(28 * DAY_MS));
  assert.deepEqual(reviveTouch.touchKinds, ['self_recall', 'explore', 'self_recall']);
  assert.equal(repo.findTouches({ recordId }).length, 3);
  const revivedRecall = await handle.recall({ ...scope, query: '渡鸦 人脸 记忆', topK: 5 });
  assert.ok(revivedRecall.hits.some((entry) => entry.record.id === recordId));

  // ---- 10. encounter: spark -> open_question(origin=encounter); gates/TTL ---
  const beforeEncounter = counts(repo);
  const encounter = handle.internal.record_encounter({
    ...scope,
    opKey: 'm15e-encounter-1',
    sourceKind: 'world_look',
    sourceRef: 'world:look:raven-feather',
    observedCue: '窗台上落了一根渡鸦羽毛，旁边的木框上有细小的刻痕。',
  });
  assert.equal(encounter.ok, true, JSON.stringify(encounter));
  const encounterId = encounter.encounterId;
  assert.equal(encounter.replayed, false);
  assert.equal(encounter.encounter.state, 'noticed');
  assert.equal(encounter.encounter.ttlAt, isoAt(28 * DAY_MS + ENCOUNTER_TTL_MS));
  assert.equal(encounter.encounter.sourceKind, 'world_look');
  assert.equal(encounter.encounter.sourceRef, 'world:look:raven-feather');
  assert.deepEqual(counts(repo), beforeEncounter, 'record_encounter writes no long-term row/touch');
  assert.equal(repo.findEncounters({}).length, 1);

  const spark = handle.internal.encounter.spark({
    ...scope,
    opKey: 'm15e-encounter-spark-1',
    encounterId,
    curious: true,
    herWords: '渡鸦的羽毛为什么在光下泛蓝？我想知道。',
    whyNow: '看到窗外那根渡鸦羽毛',
    gap: { known: ['渡鸦的羽毛是黑色的'], missing: '蓝光从哪来', guesses: [] },
  });
  assert.equal(spark.ok, true, JSON.stringify(spark));
  assert.equal(spark.encounter.state, 'sparked');
  assert.equal(spark.question.origin, 'encounter');
  assert.equal(spark.question.originRef, encounterId);
  assert.equal(spark.question.state, 'open');
  const encounterQuestionId = spark.questionId;
  assert.equal(repo.getQuestion(encounterQuestionId).origin, 'encounter');
  assert.equal(repo.findQuestions({}).length, beforeEncounter.questions + 1);
  assert.equal(repo.findRecords({}).length, beforeEncounter.records);
  assert.equal(repo.findEvidence({}).length, beforeEncounter.evidence);
  assert.equal(repo.findTouches({}).length, beforeEncounter.touches);

  // curious!==true is refused, persists ignored (terminal), and writes no question.
  const encounter2 = handle.internal.record_encounter({
    ...scope,
    opKey: 'm15e-encounter-2',
    sourceKind: 'world_look',
    sourceRef: 'world:look:raven-feather-2',
    observedCue: '又在同一处看到一根羽毛。',
  });
  assert.equal(encounter2.ok, true);
  const notCurious = handle.internal.encounter.spark({
    ...scope,
    opKey: 'm15e-encounter-spark-2',
    encounterId: encounter2.encounterId,
    curious: false,
    herWords: '这根羽毛为什么有刻痕？',
    whyNow: '又看到一根羽毛',
    gap: { known: [], missing: '刻痕是什么', guesses: [] },
  });
  assert.equal(notCurious.ok, false);
  assert.equal(notCurious.code, 'NOT_CURIOUS');
  assert.equal(notCurious.encounter.state, 'ignored');
  assert.equal(repo.getEncounter(encounter2.encounterId).state, 'ignored');
  assert.equal(repo.findQuestions({}).length, beforeEncounter.questions + 1);
  assert.equal(repo.findRecords({}).length, beforeEncounter.records);

  // TTL sweep: an unsparked Encounter expires without record/evidence/touch.
  const encounter3 = handle.internal.record_encounter({
    ...scope,
    opKey: 'm15e-encounter-3',
    sourceKind: 'world_look',
    sourceRef: 'world:look:raven-feather-3',
    observedCue: '第三根羽毛，在风里转了一下。',
  });
  assert.equal(encounter3.ok, true);
  temp.clock.now = isoAt(29 * DAY_MS);
  const sweep = handle.internal.maintenance.runEncounterSweep({
    ...scope, now: temp.clock.now, opKey: 'm15e-encounter-sweep',
  });
  assert.equal(sweep.ok, true, JSON.stringify(sweep));
  assert.ok(sweep.expired.includes(encounter3.encounterId));
  assert.equal(repo.getEncounter(encounter3.encounterId).state, 'expired');
  assert.equal(repo.getEncounter(encounterId).state, 'sparked');
  assert.equal(repo.findQuestions({}).length, beforeEncounter.questions + 1);
  assert.equal(repo.findRecords({}).length, beforeEncounter.records);
  assert.equal(repo.findEvidence({}).length, beforeEncounter.evidence);
  assert.equal(repo.findTouches({}).length, beforeEncounter.touches);

  // ---- 11. a second record + existing edge (for DNM's association path) -----
  const secondAppraisal = writeAppraise(handle, scope, {
    opKey: 'm15e-second-appraise',
    questionId: encounterQuestionId,
    herWords: '渡鸦的羽毛在光下泛蓝，我想知道为什么会这样。',
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: '渡鸦羽毛的蓝光来自结构色，不是色素。' },
  });
  const secondRecordId = secondAppraisal.recordId;
  assert.equal(secondAppraisal.record.confidence, 0.3);
  assert.equal(repo.findRecords({}).length, 2);
  repo.insertAssociationEdge({
    id: nextId('edge'),
    fromRecordId: recordId,
    toRecordId: secondRecordId,
    relation: 'thematic',
    why: '她由渡鸦的记忆想到渡鸦的羽毛。',
    strength: 0.6,
    coActivationCount: 0,
    lastActivatedAt: null,
    createdAt: temp.clock.now,
    updatedAt: temp.clock.now,
  });
  assert.equal(repo.findAssociationEdges({}).length, 1);
  await handle.internal.index.whenIdle();

  const assocBefore = handle.internal.associate({
    ...scope, opKey: 'm15e-assoc-before', cue: '渡鸦 羽毛', limit: 2,
  });
  assert.equal(assocBefore.ok, true, JSON.stringify(assocBefore));
  assert.ok(
    assocBefore.candidates.some((candidate) => (
      candidate.sourceMemoryId === recordId && candidate.targetMemoryId === secondRecordId
    )),
    'DNM precondition: the real edge yields a candidate in the open state',
  );

  // ---- 12. DoNotMention record target: hide all derived read paths ----------
  const dnm = handle.internal.control.addDoNotMention({
    ...scope,
    opKey: 'm15e-dnm-add',
    scope: OWNER,
    target: { kind: 'record', ref: secondRecordId },
  });
  assert.equal(dnm.ok, true, JSON.stringify(dnm));
  assert.equal(dnm.changed, true);
  const dnmId = dnm.doNotMentionId;
  assert.equal(repo.getDoNotMention(dnmId).state, 'active');
  assert.deepEqual(repo.getDoNotMention(dnmId).target, { kind: 'record', ref: secondRecordId });

  // Data is filtered, never deleted.
  assert.ok(repo.getRecord(secondRecordId));
  assert.equal(repo.getRecord(secondRecordId).state, 'provisional');
  assert.equal(repo.findRecords({}).length, 2);

  assert.equal(handle.read({ ...scope, id: secondRecordId }), null);
  assert.ok(handle.read({ ...scope, id: recordId }));

  const dnmRecall = await handle.recall({ ...scope, query: '渡鸦 人脸 羽毛', topK: 10 });
  assert.equal(dnmRecall.ok, true);
  assert.equal(dnmRecall.hits.some((entry) => entry.record.id === secondRecordId), false);
  assert.equal(dnmRecall.files.some((file) => file.recordId === secondRecordId), false);
  assert.ok(dnmRecall.hits.some((entry) => entry.record.id === recordId));

  const dnmIndex = handle.internal.index.search({ ...scope, cue: '渡鸦 羽毛' });
  assert.equal(dnmIndex.ok, true);
  assert.equal(dnmIndex.hits.some((hit) => hit.recordId === secondRecordId), false);

  const dnmProjectionTurn = 'm15e-t-dnm';
  const dnmProjection = await handle.internal.projectForStep({
    ...scope,
    query: '渡鸦 羽毛',
    turnId: dnmProjectionTurn,
    projection: { turnId: dnmProjectionTurn, sections: [], context: [] },
  });
  assert.equal(dnmProjection.ok, true);
  assert.equal(dnmProjection.clues.some((clue) => clue.id === secondRecordId), false);
  assert.equal(JSON.stringify(dnmProjection).includes('结构色'), false);

  const dnmCallbackTurn = 'm15e-t-dnm-cb';
  const dnmCallback = await handle.internal.projectForStep({
    ...scope,
    query: 'zzzz-no-hit-cue',
    mode: 'companion',
    turnId: dnmCallbackTurn,
    projection: { turnId: dnmCallbackTurn, sections: [], context: [] },
    callbacks: [
      { record: repo.getRecord(secondRecordId), matchedWhy: 'hidden callback' },
      { record: repo.getRecord(recordId), matchedWhy: 'visible callback' },
    ],
  });
  assert.equal(dnmCallback.ok, true);
  const dnmCallbacks = dnmCallback.clues.filter((clue) => clue.kind === 'callback');
  assert.equal(dnmCallbacks.some((clue) => clue.id === secondRecordId), false);
  assert.deepEqual(dnmCallbacks.map((clue) => clue.id), [recordId]);

  const dnmAssoc = handle.internal.associate({
    ...scope, opKey: 'm15e-assoc-after-dnm', cue: '渡鸦 羽毛', limit: 2,
  });
  assert.equal(dnmAssoc.ok, true, JSON.stringify(dnmAssoc));
  assert.equal(
    dnmAssoc.candidates.some((candidate) => (
      candidate.sourceMemoryId === secondRecordId || candidate.targetMemoryId === secondRecordId
    )),
    false,
  );

  const dnmExport = handle.internal.cleanup.exportData(scope);
  assert.equal(dnmExport.ok, true, JSON.stringify(dnmExport));
  assert.equal(dnmExport.records.some((record) => record.id === secondRecordId), false);
  assert.equal(JSON.stringify(dnmExport).includes('结构色'), false);
  assert.ok(dnmExport.records.some((record) => record.id === recordId));
  assert.equal(handle.internal.control.listDoNotMentions(scope).total, 1);

  // ---- 13. revoke restores visibility through every derived path ------------
  const revoked = handle.internal.control.revokeDoNotMention({
    ...scope, opKey: 'm15e-dnm-revoke', id: dnmId,
  });
  assert.equal(revoked.ok, true, JSON.stringify(revoked));
  assert.equal(revoked.changed, true);
  assert.equal(repo.getDoNotMention(dnmId).state, 'revoked');
  assert.ok(handle.read({ ...scope, id: secondRecordId }));
  const afterRevoke = await handle.recall({ ...scope, query: '渡鸦 人脸 羽毛', topK: 10 });
  assert.equal(afterRevoke.hits.some((entry) => entry.record.id === secondRecordId), true);
  const afterRevokeIndex = handle.internal.index.search({ ...scope, cue: '渡鸦 羽毛' });
  assert.equal(afterRevokeIndex.hits.some((hit) => hit.recordId === secondRecordId), true);
  const revokedTurn = 'm15e-t-dnm-revoked';
  const afterRevokeProjection = await handle.internal.projectForStep({
    ...scope,
    query: '渡鸦 羽毛',
    turnId: revokedTurn,
    projection: { turnId: revokedTurn, sections: [], context: [] },
  });
  assert.equal(afterRevokeProjection.ok, true);
  assert.equal(afterRevokeProjection.clues.some((clue) => clue.id === secondRecordId), true);
  const afterRevokeExport = handle.internal.cleanup.exportData(scope);
  assert.equal(afterRevokeExport.records.some((record) => record.id === secondRecordId), true);
  assert.equal(repo.findRecords({}).length, 2);

  // ---- 14. close + reopen the same real SQLite file ---------------------------
  const recordsBeforeRestart = structuredClone(repo.findRecords({}));
  const evidenceBeforeRestart = structuredClone(repo.findEvidence({}));
  const touchesBeforeRestart = structuredClone(repo.findTouches({}));
  const auditsBeforeRestart = structuredClone(repo.findAudits({}));
  const metaBeforeRestart = structuredClone(repo.listMeta());
  const questionsBeforeRestart = structuredClone(repo.findQuestions({}));
  const encountersBeforeRestart = structuredClone(repo.findEncounters({}));
  const dnmBeforeRestart = structuredClone(repo.getDoNotMention(dnmId));
  assert.equal(touchesBeforeRestart.length, 3);
  assert.equal(evidenceBeforeRestart[0].verification, 'snapshot_verified');

  provider.close();
  assert.equal(handle.status().connected, false);
  assert.equal(repo.isOpen, true, 'caller-supplied Repository stays owned by the caller');
  repo.close();
  assert.equal(repo.isOpen, false);
  assert.ok(statSync(temp.databasePath).size > 0);

  const reopened = temp.reopen({ searchTransport, fetchTransport });
  repo = reopened.repo;
  handle = reopened.handle;
  provider = reopened.provider;
  assert.equal(repo.isOpen, true);
  assert.equal(handle.status().connected, true);
  assert.deepEqual(repo.findRecords({}), recordsBeforeRestart);
  assert.deepEqual(repo.findEvidence({}), evidenceBeforeRestart);
  assert.deepEqual(repo.findTouches({}), touchesBeforeRestart);
  assert.deepEqual(repo.findAudits({}), auditsBeforeRestart);
  assert.deepEqual(repo.listMeta(), metaBeforeRestart);
  assert.deepEqual(repo.findQuestions({}), questionsBeforeRestart);
  assert.deepEqual(repo.findEncounters({}), encountersBeforeRestart);
  assert.deepEqual(repo.getDoNotMention(dnmId), dnmBeforeRestart);

  const afterRestartRecall = await handle.recall({ ...scope, query: '渡鸦 人脸 羽毛', topK: 10 });
  assert.equal(afterRestartRecall.ok, true);
  assert.equal(afterRestartRecall.hits.some((entry) => entry.record.id === recordId), true);
  assert.equal(afterRestartRecall.hits.some((entry) => entry.record.id === secondRecordId), true);
  assert.ok(handle.read({ ...scope, id: recordId }));
  const revivedRow = repo.getRecord(recordId);
  assert.equal(revivedRow.curiosityState, 'fresh');
  assert.equal(revivedRow.touchCount, 3);
  assert.equal(revivedRow.lastTouchedAt, isoAt(28 * DAY_MS));
  assert.deepEqual(revivedRow.touchKinds, ['self_recall', 'explore', 'self_recall']);
  assert.equal(repo.getRecord(secondRecordId).confidence, 0.3);
  assert.equal(repo.findQuestions({ origin: 'encounter' }).length, 1);

  // opKey receipts survive the restart: the same appraise is still a replay.
  const replayAfterRestart = handle.write({
    ...scope, action: 'appraise_and_commit', request: { ...appraisalRequest },
  });
  assert.equal(replayAfterRestart.ok, true, JSON.stringify(replayAfterRestart));
  assert.equal(replayAfterRestart.replayed, true);
  assert.equal(replayAfterRestart.recordId, recordId);
  assert.equal(repo.findRecords({}).length, 2);

  // Post-restart maintenance still sees the persisted lastTouchedAt: 14 more
  // days after the 28d revival takes recordId from fresh -> cooling.
  temp.clock.now = isoAt(42 * DAY_MS);
  const decayAfterRestart = handle.internal.maintenance.runDecay({
    ...scope, now: temp.clock.now, opKey: 'm15e-decay-after-restart',
  });
  assert.equal(decayAfterRestart.ok, true, JSON.stringify(decayAfterRestart));
  assert.equal(repo.getRecord(recordId).curiosityState, 'cooling');
  assert.equal(repo.getRecord(secondRecordId).curiosityState, 'fresh');
});

// ===========================================================================
// #2 — contradiction / expiry / supersede / restore / restart
// ===========================================================================

test('M15 exit e2e #2: conflict→resolve(superseded)→supersede→expiry→restore→restart', async (t) => {
  const temp = makeTempWorld(t);
  let { repo, provider, handle } = temp.world;
  const scope = ownerScope();
  const clock = temp.clock;

  function makeRecord(tag, gist, words) {
    const opened = writeOpen(handle, scope, {
      opKey: `m15e-ct-${tag}-open`,
      herWords: words,
      whyInteresting: `想弄明白 ${tag}`,
      gap: { known: [], missing: `关于 ${tag} 的缺口`, guesses: [] },
      whyNow: '这一轮她自己问起',
    });
    const evidenceId = seedEvidence(repo, opened.questionId, `m15e-ct-${tag}`, clock.now);
    const appraised = writeAppraise(handle, scope, {
      opKey: `m15e-ct-${tag}-appraise`,
      questionId: opened.questionId,
      herWords: `${words}（记录）`,
      curious: true,
      decision: 'commit',
      candidate: { kind: 'semantic', gist },
    });
    assert.deepEqual(appraised.record.evidenceIds, [evidenceId]);
    return { ...appraised, questionId: opened.questionId, evidenceId };
  }

  const a = makeRecord('a', '渡鸦能记住人脸，实验记录持续数年。', '渡鸦真的记得住人脸吗？');
  assert.equal(a.record.state, 'provisional');
  const evidenceA = a.evidenceId;

  // B appraises its own question and explicitly conflicts with A.
  const bOpened = writeOpen(handle, scope, {
    opKey: 'm15e-ct-b-open',
    herWords: '新实验说渡鸦只能记住几个月，这和之前不一样。',
    whyInteresting: '想知道哪个说法对',
    gap: { known: [], missing: '渡鸦到底能记多久', guesses: [] },
    whyNow: '看到新的实验结果',
  });
  const evidenceB = seedEvidence(repo, bOpened.questionId, 'm15e-ct-b', clock.now);
  const b = writeAppraise(handle, scope, {
    opKey: 'm15e-ct-b-appraise',
    questionId: bOpened.questionId,
    herWords: '新实验说渡鸦只能记住几个月的脸。',
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: '渡鸦只能记住几个月的脸。' },
    conflictsWith: [a.recordId],
  });
  const contradictionId = b.contradictionId;
  assert.ok(contradictionId);
  const openedConflict = repo.getContradiction(contradictionId);
  assert.equal(openedConflict.state, 'open');
  assert.equal(openedConflict.resolution, null);
  assert.equal(openedConflict.questionId, bOpened.questionId);
  assert.deepEqual(openedConflict.recordIds, [b.recordId, a.recordId]);
  assert.deepEqual(new Set(openedConflict.evidenceIds), new Set([evidenceB, evidenceA]));
  assert.equal(repo.getRecord(a.recordId).state, 'disputed');
  assert.equal(repo.getRecord(b.recordId).state, 'disputed');
  assert.equal(repo.getRecord(a.recordId).gist, '渡鸦能记住人脸，实验记录持续数年。');
  // Both evidence chains survive the conflict; no silent overwrite.
  assert.deepEqual(repo.listRecordEvidence(a.recordId), [evidenceA]);
  assert.deepEqual(repo.listRecordEvidence(b.recordId), [evidenceB]);
  assert.equal(repo.getEvidence(evidenceA).state, 'active');
  assert.equal(repo.getEvidence(evidenceB).state, 'active');
  assert.equal(repo.findRecords({}).length, 2);

  // resolve(superseded): old loser -> superseded + loser.supersededBy=winner;
  // winner returns to provisional and wins the supersedes chain.
  const resolved = handle.internal.contradiction.resolve({
    ...scope,
    opKey: 'm15e-ct-resolve-1',
    contradictionId,
    resolution: 'superseded',
  });
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  assert.equal(resolved.state, 'resolved');
  assert.equal(resolved.resolution, 'superseded');
  assert.equal(resolved.contradiction.state, 'resolved');
  assert.equal(repo.getContradiction(contradictionId).resolution, 'superseded');
  let aRow = repo.getRecord(a.recordId);
  let bRow = repo.getRecord(b.recordId);
  assert.equal(aRow.state, 'superseded');
  assert.equal(aRow.supersededBy, b.recordId);
  assert.equal(bRow.state, 'provisional');
  assert.equal(bRow.supersedes, a.recordId);
  assert.deepEqual(repo.listRecordEvidence(a.recordId), [evidenceA]);
  assert.deepEqual(repo.listRecordEvidence(b.recordId), [evidenceB]);
  const resolvedReplay = handle.internal.contradiction.resolve({
    ...scope, opKey: 'm15e-ct-resolve-1', contradictionId, resolution: 'superseded',
  });
  assert.equal(resolvedReplay.replayed, true);
  assert.equal(resolvedReplay.contradiction.state, 'resolved');

  // Standalone supersede extends the chain B -> C while preserving the old links.
  const c = makeRecord('c', '渡鸦能记住好几年的脸，长期实验支持。', '渡鸦能记好几年，这件事又有了新证据。');
  const supersededB = handle.internal.contradiction.supersede({
    ...scope,
    opKey: 'm15e-ct-supersede-1',
    recordId: b.recordId,
    supersededBy: c.recordId,
  });
  assert.equal(supersededB.ok, true, JSON.stringify(supersededB));
  aRow = repo.getRecord(a.recordId);
  bRow = repo.getRecord(b.recordId);
  const cRow = repo.getRecord(c.recordId);
  assert.equal(aRow.supersededBy, b.recordId, 'A keeps pointing at B');
  assert.equal(bRow.state, 'superseded');
  assert.equal(bRow.supersededBy, c.recordId);
  assert.equal(bRow.supersedes, a.recordId);
  assert.equal(cRow.state, 'provisional');
  assert.equal(cRow.supersedes, b.recordId);
  assert.equal(repo.findRecords({}).length, 3);
  assert.deepEqual(repo.listRecordEvidence(a.recordId), [evidenceA]);
  assert.deepEqual(repo.listRecordEvidence(b.recordId), [evidenceB]);

  // expiry: expiresAt and validTo at <= now become expired, evidence intact.
  const d = makeRecord('d', '渡鸦在树上藏食物，过几天还能找到。', '渡鸦藏食物的地方还记得吗？');
  const e = makeRecord('e', '渡鸦会记住谁给过它食物。', '渡鸦会记住喂过它的人吗？');
  const expiresD = isoAt(2 * DAY_MS);
  const validToE = isoAt(3 * DAY_MS);
  repo.updateRecord(d.recordId, { expiresAt: expiresD });
  repo.updateRecord(e.recordId, { validTo: validToE });

  clock.now = isoAt(2 * DAY_MS);
  // G1 auto round: a normal recall triggers the contradiction expireDue sweep
  // (no explicit maintenance call and no caller-supplied opKey).
  const recallAt2d = await handle.recall({ ...scope, query: '渡鸦', topK: 50 });
  assert.equal(recallAt2d.ok, true);
  assert.equal(repo.getMeta('maintenance.lazy_at'), clock.now);
  assert.equal(repo.getRecord(d.recordId).state, 'expired');
  assert.equal(repo.getRecord(d.recordId).gist, d.record.gist);
  assert.equal(repo.getRecord(d.recordId).confidence, d.record.confidence);
  assert.deepEqual(repo.listRecordEvidence(d.recordId), [d.evidenceId]);
  assert.equal(repo.getRecord(e.recordId).state, 'provisional');

  clock.now = isoAt(3 * DAY_MS);
  const recallAt3d = await handle.recall({ ...scope, query: '渡鸦', topK: 50 });
  assert.equal(recallAt3d.ok, true);
  assert.equal(repo.getMeta('maintenance.lazy_at'), clock.now);
  assert.equal(repo.getRecord(e.recordId).state, 'expired');
  assert.deepEqual(repo.listRecordEvidence(e.recordId), [e.evidenceId]);
  assert.equal(repo.findRecords({ state: 'expired' }).length, 2);

  // A review signal restores D (deadline renewed, evidence retained).
  const restored = handle.internal.contradiction.restore({
    ...scope,
    opKey: 'm15e-ct-restore-1',
    recordId: d.recordId,
    state: 'provisional',
    reviewed: true,
    expiresAt: isoAt(30 * DAY_MS),
  });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(restored.record.state, 'provisional');
  assert.equal(repo.getRecord(d.recordId).state, 'provisional');
  assert.equal(repo.getRecord(d.recordId).expiresAt, isoAt(30 * DAY_MS));
  assert.deepEqual(repo.listRecordEvidence(d.recordId), [d.evidenceId]);

  // Recall hard-filters the non-live states: A/B superseded, E expired.
  const recall = await handle.recall({ ...scope, query: '渡鸦', topK: 50 });
  assert.equal(recall.ok, true);
  const recalledIds = recall.hits.map((entry) => entry.record.id);
  assert.equal(recalledIds.includes(a.recordId), false);
  assert.equal(recalledIds.includes(b.recordId), false);
  assert.equal(recalledIds.includes(e.recordId), false);
  assert.equal(recalledIds.includes(c.recordId), true);
  assert.equal(recalledIds.includes(d.recordId), true);

  // ---- restart: contradiction + supersede/expiry/restore state persists ------
  const recordCountBefore = repo.findRecords({}).length;
  const contradictionsBefore = structuredClone(repo.findContradictions({}));
  const auditsBefore = repo.findAudits({}).length;
  assert.equal(contradictionsBefore.length, 1);
  provider.close();
  repo.close();
  const reopened = temp.reopen();
  repo = reopened.repo;
  handle = reopened.handle;
  provider = reopened.provider;
  assert.equal(repo.findRecords({}).length, recordCountBefore);
  assert.deepEqual(repo.findContradictions({}), contradictionsBefore);
  assert.equal(repo.findAudits({}).length, auditsBefore);
  assert.equal(repo.getRecord(a.recordId).state, 'superseded');
  assert.equal(repo.getRecord(a.recordId).supersededBy, b.recordId);
  assert.equal(repo.getRecord(b.recordId).state, 'superseded');
  assert.equal(repo.getRecord(b.recordId).supersededBy, c.recordId);
  assert.equal(repo.getRecord(c.recordId).supersedes, b.recordId);
  assert.equal(repo.getRecord(d.recordId).state, 'provisional');
  assert.equal(repo.getRecord(d.recordId).expiresAt, isoAt(30 * DAY_MS));
  assert.equal(repo.getRecord(e.recordId).state, 'expired');
  assert.deepEqual(repo.listRecordEvidence(a.recordId), [evidenceA]);
  assert.deepEqual(repo.listRecordEvidence(b.recordId), [evidenceB]);

  const resolveReplayAfterRestart = handle.internal.contradiction.resolve({
    ...scope, opKey: 'm15e-ct-resolve-1', contradictionId, resolution: 'superseded',
  });
  assert.equal(resolveReplayAfterRestart.replayed, true);
  assert.equal(resolveReplayAfterRestart.contradiction.state, 'resolved');
  assert.equal(repo.getRecord(a.recordId).state, 'superseded');
  assert.equal(repo.findRecords({}).length, recordCountBefore);

  const afterRestartRecall = await handle.recall({ ...scope, query: '渡鸦', topK: 50 });
  assert.equal(afterRestartRecall.ok, true);
  assert.equal(afterRestartRecall.hits.some((entry) => entry.record.id === c.recordId), true);
  assert.equal(afterRestartRecall.hits.some((entry) => entry.record.id === d.recordId), true);
  assert.equal(afterRestartRecall.hits.some((entry) => entry.record.id === e.recordId), false);
});

// ===========================================================================
// #3 — sensitive card -> accept -> forget cleanup -> restart
// ===========================================================================

test('M15 exit e2e #3: sensitive pending card→accept→forget/cleanup→restart', async (t) => {
  const temp = makeTempWorld(t);
  let { repo, provider, handle } = temp.world;
  const scope = ownerScope();

  const SENSITIVE_WORDS = '最近总是焦虑失眠，情绪很低落。';
  const SENSITIVE_GIST = '她最近焦虑失眠，情绪低落。';
  const opened = writeOpen(handle, scope, {
    opKey: 'm15e-sensitive-open',
    herWords: '人为什么会失眠？我想弄清楚睡眠和情绪的关系。',
    whyInteresting: '想知道失眠和情绪的关系',
    gap: { known: ['人都会睡觉'], missing: '情绪如何影响睡眠', guesses: [] },
    whyNow: '这一轮她自己问起',
  });
  const questionId = opened.questionId;
  assert.equal(repo.findRecords({}).length, 0);

  // Sensitive words force a pending visible card instead of a silent record.
  const staged = writeAppraise(handle, scope, {
    opKey: 'm15e-sensitive-appraise',
    questionId,
    inquiryId: null,
    herWords: SENSITIVE_WORDS,
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: SENSITIVE_GIST },
  });
  assert.equal(staged.pending, true);
  assert.equal(staged.status, 'pending');
  const cardId = staged.cardId;
  assert.ok(cardId);
  assert.equal(staged.recordId, undefined);
  assert.ok(staged.card.categories.includes('emotion'));
  assert.equal(repo.findRecords({}).length, 0);
  assert.equal(repo.findAppraisals({}).length, 0);
  assert.equal(repo.findTouches({}).length, 0);
  const hiddenPending = await handle.recall({ ...scope, query: '焦虑 失眠 情绪', topK: 5 });
  assert.equal(hiddenPending.hits.length, 0);
  assert.equal(hiddenPending.files.length, 0);

  const pendingList = handle.internal.control.listSensitiveCards(scope);
  assert.equal(pendingList.ok, true);
  assert.equal(pendingList.count, 1);
  assert.equal(pendingList.cards[0].id, cardId);
  assert.equal(pendingList.cards[0].status, 'pending');
  assert.equal(pendingList.cards[0].preview.gist, SENSITIVE_GIST);

  // Owner accepts the card: one record appears, sensitivity is retained.
  const accepted = handle.internal.control.resolveSensitiveCard({
    ...scope,
    cardId,
    action: 'accept',
    opKey: 'm15e-sensitive-accept',
  });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.replayed, false);
  assert.equal(accepted.status, 'accepted');
  const sensitiveRecordId = accepted.recordId;
  assert.ok(sensitiveRecordId);
  const sensitiveRow = repo.getRecord(sensitiveRecordId);
  assert.equal(sensitiveRow.gist, SENSITIVE_GIST);
  assert.equal(sensitiveRow.herWords, SENSITIVE_WORDS);
  assert.equal(sensitiveRow.fromQuestionId, questionId);
  assert.notEqual(sensitiveRow.sensitivity, 'none');
  assert.equal(sensitiveRow.state, 'provisional');
  assert.equal(repo.findRecords({}).length, 1);
  assert.equal(repo.findAppraisals({ questionId }).length, 1);
  assert.equal(repo.findTouches({}).length, 0);
  assert.equal(handle.internal.control.listSensitiveCards(scope).count, 1);

  const afterAccept = await handle.recall({ ...scope, query: '焦虑 失眠 情绪', topK: 5 });
  assert.equal(afterAccept.ok, true);
  assert.ok(afterAccept.hits.some((entry) => entry.record.id === sensitiveRecordId));
  assert.ok(handle.read({ ...scope, id: sensitiveRecordId }));

  // A second sensitive card left pending is not auto-written; resolving it as
  // doNotRemember dismisses it without adding a record.
  const opened2 = writeOpen(handle, scope, {
    opKey: 'm15e-sensitive-open-2',
    herWords: '为什么一焦虑就睡不着？我想知道。',
    whyInteresting: '想知道焦虑和睡眠',
    gap: { known: [], missing: '焦虑如何影响睡眠', guesses: [] },
    whyNow: '这一轮她自己问起',
  });
  const staged2 = writeAppraise(handle, scope, {
    opKey: 'm15e-sensitive-appraise-2',
    questionId: opened2.questionId,
    herWords: SENSITIVE_WORDS,
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: SENSITIVE_GIST },
  });
  assert.equal(staged2.pending, true);
  assert.ok(staged2.cardId);
  assert.equal(staged2.cardId === cardId, false);
  assert.equal(repo.findRecords({}).length, 1);
  const pendingAgain = handle.internal.control.listSensitiveCards({ ...scope, status: 'pending' });
  assert.equal(pendingAgain.count, 1);
  const dismissed = handle.internal.control.resolveSensitiveCard({
    ...scope,
    cardId: staged2.cardId,
    action: 'doNotRemember',
    opKey: 'm15e-sensitive-do-not-remember',
  });
  assert.equal(dismissed.ok, true, JSON.stringify(dismissed));
  assert.equal(dismissed.status, 'do_not_remember');
  assert.equal(repo.findRecords({}).length, 1);
  assert.equal(handle.internal.control.listSensitiveCards({ ...scope, status: 'pending' }).count, 0);

  // ---- cleanup: forget removes bodies from read/recall/index/export ----------
  await handle.internal.index.whenIdle();
  const beforeForgetIndex = handle.internal.index.search({ ...scope, cue: '焦虑' });
  assert.ok(beforeForgetIndex.hits.some((hit) => hit.recordId === sensitiveRecordId));

  const bodyTexts = [SENSITIVE_GIST, SENSITIVE_WORDS];
  const residualBefore = handle.internal.cleanup.deletionResidual({
    ...scope, recordId: sensitiveRecordId, bodyTexts,
  });
  assert.equal(residualBefore.ok, true, JSON.stringify(residualBefore));
  assert.equal(residualBefore.tombstoned, false);

  const deleted = handle.internal.control.delete({
    ...scope,
    opKey: 'm15e-cleanup-forget',
    recordId: sensitiveRecordId,
  });
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.equal(deleted.state, 'forgotten');
  assert.equal(repo.getRecord(sensitiveRecordId).state, 'forgotten');
  const tombstone = repo.getTombstone(sensitiveRecordId);
  assert.ok(tombstone);
  assert.equal(tombstone.recordId, sensitiveRecordId);
  assert.equal(tombstone.action, 'forget');
  assert.equal(handle.read({ ...scope, id: sensitiveRecordId }), null);

  const afterForgetRecall = await handle.recall({ ...scope, query: '焦虑 失眠 情绪', topK: 5 });
  assert.equal(afterForgetRecall.ok, true);
  assert.equal(afterForgetRecall.hits.some((entry) => entry.record.id === sensitiveRecordId), false);
  assert.equal(JSON.stringify(afterForgetRecall).includes(SENSITIVE_GIST), false);
  assert.equal(JSON.stringify(afterForgetRecall).includes(SENSITIVE_WORDS), false);
  await handle.internal.index.whenIdle();
  const afterForgetIndex = handle.internal.index.search({ ...scope, cue: '焦虑' });
  assert.equal(afterForgetIndex.hits.some((hit) => hit.recordId === sensitiveRecordId), false);
  const afterForgetExport = handle.internal.cleanup.exportData(scope);
  assert.equal(afterForgetExport.ok, true);
  assert.equal(afterForgetExport.records.some((record) => record.id === sensitiveRecordId), false);
  assert.equal(JSON.stringify(afterForgetExport).includes(SENSITIVE_GIST), false);
  const residualAfter = handle.internal.cleanup.deletionResidual({
    ...scope, recordId: sensitiveRecordId, bodyTexts,
  });
  assert.equal(residualAfter.ok, true, JSON.stringify(residualAfter));
  assert.equal(residualAfter.residual, 0);
  assert.equal(residualAfter.deletion_residual, 0);
  assert.equal(residualAfter.tombstoned, true);
  assert.equal(residualAfter.state, 'forgotten');

  // ---- restart: tombstones, dismissed card and cleanup residual persist ------
  const tombstoneBefore = structuredClone(repo.getTombstone(sensitiveRecordId));
  const recordsBefore = structuredClone(repo.findRecords({}));
  const auditsBefore = repo.findAudits({}).length;
  const exportBefore = structuredClone(handle.internal.cleanup.exportData(scope));
  provider.close();
  repo.close();
  const reopened = temp.reopen();
  repo = reopened.repo;
  handle = reopened.handle;
  provider = reopened.provider;

  assert.deepEqual(repo.getTombstone(sensitiveRecordId), tombstoneBefore);
  assert.deepEqual(repo.findRecords({}), recordsBefore);
  assert.equal(repo.findAudits({}).length, auditsBefore);
  assert.equal(repo.getRecord(sensitiveRecordId).state, 'forgotten');
  assert.deepEqual(handle.internal.cleanup.exportData(scope), exportBefore);

  const afterRestartRead = await handle.read({ ...scope, id: sensitiveRecordId });
  assert.equal(afterRestartRead, null);
  const afterRestartRecall = await handle.recall({ ...scope, query: '焦虑 失眠 情绪', topK: 5 });
  assert.equal(afterRestartRecall.hits.some((entry) => entry.record.id === sensitiveRecordId), false);
  const afterRestartResidual = handle.internal.cleanup.deletionResidual({
    ...scope, recordId: sensitiveRecordId, bodyTexts,
  });
  assert.equal(afterRestartResidual.ok, true, JSON.stringify(afterRestartResidual));
  assert.equal(afterRestartResidual.residual, 0);
  assert.equal(afterRestartResidual.tombstoned, true);
  const afterRestartIndex = handle.internal.index.search({ ...scope, cue: '焦虑' });
  assert.equal(afterRestartIndex.hits.some((hit) => hit.recordId === sensitiveRecordId), false);
  assert.equal(handle.internal.control.listSensitiveCards({ ...scope, status: 'pending' }).count, 0);
  assert.equal(
    handle.internal.control.listSensitiveCards({ ...scope, status: 'do_not_remember' }).count,
    1,
  );
  assert.equal(repo.findRecords({}).length, 1);
});

// ===========================================================================
// #4 — G3: begin_inquiry / record_evidence feed the turn context, so explore
//      is allowed without a manual noteTurnContext call
// ===========================================================================

test('M15 exit e2e #4: begin_inquiry→record_evidence auto register turn context→explore touch', async (t) => {
  const temp = makeTempWorld(t);
  const { repo, handle } = temp.world;
  const scope = ownerScope();

  const opened = writeOpen(handle, scope, {
    opKey: 'm15e-auto-context-open',
    herWords: '渡鸦能记住人脸多久？我想弄清楚。',
    whyInteresting: '想知道渡鸦能记多久',
    gap: { known: ['渡鸦会认人'], missing: '能记多久', guesses: [] },
    whyNow: '这一轮她自己问起',
  });
  const appraised = writeAppraise(handle, scope, {
    opKey: 'm15e-auto-context-appraise',
    questionId: opened.questionId,
    herWords: '原来渡鸦能记住好几年。',
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: '渡鸦能记住人脸好几年。' },
  });
  const recordId = appraised.recordId;

  // A projected turn sets the provider-owned authoritative turn and shows the
  // record. The record is therefore blocked for self_recall, but explore is
  // allowed once a real inquiry/evidence from this turn is in its context.
  const turnId = 'm15e-auto-context-turn';
  const projected = await handle.internal.projectForStep({
    ...scope,
    query: '渡鸦 人脸 记忆',
    turnId,
    projection: { turnId, sections: [], context: [] },
  });
  assert.equal(projected.ok, true);
  assert.equal(projected.turnId, turnId);
  assert.equal(projected.shownRecordIds.includes(recordId), true);
  assert.deepEqual(handle.internal.getTurnContext({ ...scope, turnId }).inquiryIds, []);
  assert.deepEqual(handle.internal.getTurnContext({ ...scope, turnId }).evidenceIds, []);

  const opened2 = writeOpen(handle, scope, {
    opKey: 'm15e-auto-context-open-2',
    herWords: '渡鸦为什么能记住人脸？我想知道这个机制。',
    whyInteresting: '想知道渡鸦认脸的机制',
    gap: { known: [], missing: '认脸的机制', guesses: [] },
    whyNow: '这一轮她自己问起',
  });
  const begin = handle.write({
    ...scope,
    action: 'begin_inquiry',
    opKey: 'm15e-auto-context-begin',
    questionId: opened2.questionId,
    trigger: 'manual',
  });
  assert.equal(begin.ok, true, JSON.stringify(begin));
  const inquiryId = begin.inquiryId;
  const contextAfterBegin = handle.internal.getTurnContext({ ...scope, turnId });
  assert.deepEqual(contextAfterBegin.inquiryIds, [inquiryId]);
  assert.deepEqual(contextAfterBegin.evidenceIds, []);
  assert.equal(begin.question.state, 'in_check');
  assert.equal(repo.getQuestion(opened2.questionId).state, 'in_check');

  // No noteTurnContext call: the successful record_evidence is expected to
  // register its id in the same authoritative turn context by itself.
  const evidenceOut = handle.internal.record_evidence({
    ...scope,
    opKey: 'm15e-auto-context-evidence',
    inquiryId,
    questionId: opened2.questionId,
    kind: 'web',
    url: 'https://example.test/raven-face-mechanism',
    title: 'Raven face mechanism',
    quote: 'Ravens can remember human faces for years.',
    accessedAt: temp.clock.now,
    credibility: 0.5,
    verification: 'attested_by_her',
  });
  assert.equal(evidenceOut.ok, true, JSON.stringify(evidenceOut));
  assert.equal(evidenceOut.accepted, true);
  const evidenceId = evidenceOut.evidenceId;
  assert.equal(repo.getEvidence(evidenceId).verification, 'attested_by_her');
  const contextAfterEvidence = handle.internal.getTurnContext({ ...scope, turnId });
  assert.deepEqual(contextAfterEvidence.inquiryIds, [inquiryId]);
  assert.deepEqual(contextAfterEvidence.evidenceIds, [evidenceId]);

  const explore = handle.internal.curiosity_touch({
    ...scope,
    recordId,
    via: 'explore',
    success: true,
    sourceRef: 'inquiry:auto-wired',
    inquiryId,
    evidenceId,
    attemptId: 'm15e-auto-context-touch-1',
  });
  assert.equal(explore.ok, true, JSON.stringify(explore));
  assert.equal(explore.applied, true);
  assert.equal(explore.attestation, 'instrumented');
  assert.equal(explore.curiosityState, 'fresh');
  assert.equal(explore.touchCount, 1);
  assert.equal(explore.lastTouchedAt, temp.clock.now);
  const touches = repo.findTouches({ recordId });
  assert.equal(touches.length, 1);
  assert.equal(touches[0].via, 'explore');
  assert.equal(touches[0].inquiryId, inquiryId);
  assert.equal(touches[0].evidenceId, evidenceId);
  assert.equal(repo.getRecord(recordId).touchCount, 1);

  // The same turn's shown record still blocks a self_recall attempt.
  const blocked = handle.internal.curiosity_touch({
    ...scope,
    recordId,
    via: 'self_recall',
    success: true,
    sourceRef: 'turn:auto-context',
    attemptId: 'm15e-auto-context-touch-2',
  });
  assert.equal(blocked.ok, true);
  assert.equal(blocked.applied, false);
  assert.equal(blocked.code, 'INJECTED_THIS_TURN');
  assert.equal(repo.getRecord(recordId).touchCount, 1);
});
