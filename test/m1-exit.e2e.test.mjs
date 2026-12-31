/**
 * M1-09-C1 — committed M1 exit e2e.
 *
 * One sequential replay of the gate's 19 ad-hoc exit checks over a real
 * file-SQLite Repository and the real createAssociativeMemoryProvider/handle:
 *
 *   open_question -> recall (no record yet) -> evidence -> appraise (gate) ->
 *   real record + evidence -> opKey replay -> recall/read -> projectForStep ->
 *   control (list/why/pause/DoNotMention/global pause) -> anchor -> 50x read-only
 *   -> sensitive pending card -> accept -> pause+delete persistence -> close ->
 *   reopen the same file DB -> read/recall/projection/control still work.
 *
 * No real DSH/fish profile is touched: the descriptor (in
 * scripts/m1-exit-harness.mjs) is a plain local fake with the same shape the
 * contract tests use, and the DB lives in a mkdtemp directory under
 * os.tmpdir() (removed in t.after).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  M1_EXIT_NOW as NOW,
  M1_EXIT_OWNER as OWNER,
  M1_EXIT_SESSION as SESSION,
  makeExitTempDir,
  openExitHarness,
  removeExitTempDir,
} from '../scripts/m1-exit-harness.mjs';
import { CONTROL_CODES } from '../src/services/control-service.mjs';
import { GLOBAL_PAUSE_META_KEY } from '../src/services/control-flags.mjs';
import { PROVIDER_CLUE_MARKER } from '../src/services/projection.mjs';

const REVIEW_AT = '2027-01-26T04:00:00.000Z';

const HER_WORDS = '渡鸦真的记得住人脸吗？我想知道能记多久。';
const WHY_INTERESTING = '我想知道渡鸦能记多久';
const WHY_NOW = '这一轮她自己问起';
const GAP = { known: ['渡鸦会认人'], missing: '能记多久', guesses: ['也许几个月'] };
const APPRAISAL_WORDS = '原来能记好几年，不过实验只有 12 只鸟';
const GIST = '渡鸦能记住人脸，实验记录持续数年';
const SENSITIVE_WORDS = '最近总是焦虑失眠，情绪很低落。';
const SENSITIVE_GIST = '她最近焦虑失眠，情绪低落';
const ANCHOR_GIST = '主人偏好：周末上午不要提醒我开会';
const ANCHOR_SOURCE_REF = 'owner-message:m1-exit-anchor';

test('M1-09-C1 exit e2e', async (t) => {
  const { dir, databasePath } = makeExitTempDir();
  let harness = openExitHarness(databasePath);

  t.after(() => {
    try { harness.provider.close(); } catch { /* already closed */ }
    try { harness.repo.close(); } catch { /* already closed */ }
    removeExitTempDir(dir);
  });

  const scope = { sessionId: SESSION, context: { channelId: OWNER } };
  const closeup = (record) => ({
    state: record.state,
    curiosityState: record.curiosityState,
    lastTouchedAt: record.lastTouchedAt,
    touchCount: record.touchCount,
    touchKinds: record.touchKinds,
    herWords: record.herWords,
    gist: record.gist,
  });

  // --- 0. real temp file DB + connected handle --------------------------------
  assert.equal(path.dirname(databasePath), dir);
  assert.ok(databasePath.startsWith(os.tmpdir()));
  assert.ok(statSync(databasePath).size > 0);
  assert.equal(harness.repo.isOpen, true);
  assert.equal(harness.handle.status().connected, true);

  // --- 1. owner:desk gate: group ledger row + spoofed desk context denied ----
  const groupBind = harness.handle.bindSession('group-1', { channelId: 'group:g1' });
  assert.equal(groupBind.ok, false);
  assert.equal(groupBind.code, 'NOT_OWNER');
  assert.equal(groupBind.bound, false);
  const spoofedRecall = await harness.handle.recall({
    sessionId: 'group-1',
    context: { channelId: OWNER },
    query: '渡鸦',
    topK: 5,
  });
  assert.equal(spoofedRecall.ok, false);
  assert.deepEqual(spoofedRecall.hits, []);
  assert.deepEqual(spoofedRecall.files, []);
  assert.deepEqual(spoofedRecall.errors, ['NOT_OWNER']);

  // --- 2. open_question -> recall before any MemoryRecord exists --------------
  const opened = harness.handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: 'm1exit-open-1',
      herWords: HER_WORDS,
      whyInteresting: WHY_INTERESTING,
      gap: GAP,
      whyNow: WHY_NOW,
    },
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.replayed, false);
  assert.equal(opened.deduped, false);
  assert.ok(opened.questionId);
  assert.ok(opened.interestId);
  assert.equal(opened.question.id, opened.questionId);
  assert.equal(opened.question.state, 'open');
  assert.equal(opened.question.herWords, HER_WORDS);
  assert.equal(opened.question.whyNow, WHY_NOW);
  assert.equal(opened.question.gap.missing, GAP.missing);
  assert.equal(opened.interest.state, 'open');
  assert.equal(harness.repo.getQuestion(opened.questionId).id, opened.questionId);
  assert.equal(harness.repo.findQuestions({}).length, 1);
  assert.equal(harness.repo.findInterests({}).length, 1);
  assert.equal(harness.repo.findRecords({}).length, 0);

  const recallBeforeWrite = await harness.handle.recall({
    ...scope,
    query: HER_WORDS,
    topK: 5,
  });
  assert.equal(recallBeforeWrite.ok, true);
  assert.deepEqual(recallBeforeWrite.hits, []);
  assert.deepEqual(recallBeforeWrite.files, []);
  assert.deepEqual(recallBeforeWrite.gaps, []);
  assert.equal(recallBeforeWrite.questions.length, 1);
  assert.equal(recallBeforeWrite.questions[0].question.id, opened.questionId);

  // --- 3. evidence in the real Repository (inquiry -> evidence) --------------
  const inquiryId = 'inquiry_m1exit_1';
  harness.repo.insertInquiry({
    id: inquiryId,
    questionId: opened.questionId,
    trigger: 'manual',
    state: 'ready',
    budget: { search: 2, fetch: 3 },
    used: { search: 0, fetch: 0 },
    steps: [],
    policyVersion: 'm1-exit-e2e',
    startedAt: NOW,
    endedAt: null,
    stopReason: null,
    createdAt: NOW,
    updatedAt: NOW,
  });
  const evidenceId = 'evidence_m1exit_1';
  harness.repo.insertEvidence({
    id: evidenceId,
    questionId: opened.questionId,
    inquiryId,
    kind: 'web',
    url: 'https://example.test/raven-memory',
    title: 'Raven memory experiment',
    quote: 'Ravens can remember faces for years.',
    accessedAt: NOW,
    verification: 'attested_by_her',
    snapshotHash: null,
    snapshotRef: null,
    sourceRef: 'source:m1-exit-evidence',
    credibility: 0.5,
    staleAt: null,
    supersedes: null,
    state: 'active',
    createdAt: NOW,
    updatedAt: NOW,
  });
  assert.deepEqual(
    harness.repo.listEvidenceForQuestion(opened.questionId).map((row) => row.id),
    [evidenceId],
  );

  // --- 3b. appraise_and_commit passes the gate -> record + linked evidence ----
  const appraisalRequest = {
    opKey: 'm1exit-appraise-1',
    questionId: opened.questionId,
    inquiryId,
    herWords: APPRAISAL_WORDS,
    curious: true,
    decision: 'commit',
    scores: { useful: 0.9, interesting: 0.8 },
    candidate: { kind: 'semantic', gist: GIST },
  };
  const appraised = harness.handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: appraisalRequest,
  });
  assert.equal(appraised.ok, true, JSON.stringify(appraised));
  assert.equal(appraised.entry, 'curiosity');
  assert.equal(appraised.replayed, false);
  assert.equal(appraised.questionId, opened.questionId);
  assert.ok(appraised.appraisalId);
  assert.ok(appraised.recordId);
  const recordId = appraised.recordId;
  assert.equal(appraised.appraisal.id, appraised.appraisalId);
  assert.equal(appraised.appraisal.questionId, opened.questionId);
  assert.equal(appraised.appraisal.inquiryId, inquiryId);
  assert.equal(appraised.appraisal.curious, true);
  assert.equal(appraised.appraisal.decision, 'commit');
  assert.equal(appraised.appraisal.recordId, recordId);
  assert.equal(appraised.appraisal.confidenceAfter, 0.5);
  assert.equal(appraised.record.id, recordId);
  assert.equal(appraised.record.entry, 'curiosity');
  assert.equal(appraised.record.kind, 'semantic');
  assert.equal(appraised.record.gist, GIST);
  assert.equal(appraised.record.herWords, APPRAISAL_WORDS);
  assert.equal(appraised.record.fromQuestionId, opened.questionId);
  assert.equal(appraised.record.confidence, 0.5);
  assert.equal(appraised.record.state, 'provisional');
  assert.deepEqual(appraised.record.evidenceIds, [evidenceId]);
  assert.equal(appraised.record.curiosityState, 'fresh');
  assert.equal(appraised.record.touchCount, 0);
  assert.equal(appraised.record.lastTouchedAt, NOW);
  assert.equal(appraised.record.scope, OWNER);
  assert.equal(harness.repo.findRecords({}).length, 1);
  assert.equal(harness.repo.findAppraisals({}).length, 1);
  assert.equal(harness.repo.getRecord(recordId).id, recordId);
  assert.deepEqual(harness.repo.listRecordEvidence(recordId), [evidenceId]);
  assert.deepEqual(
    harness.repo.listEvidenceForRecord(recordId).map((row) => row.id),
    [evidenceId],
  );

  // --- 4. same opKey replays: no second record/appraisal ---------------------
  const replayed = harness.handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: { ...appraisalRequest },
  });
  assert.equal(replayed.ok, true, JSON.stringify(replayed));
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.recordId, recordId);
  assert.equal(replayed.appraisalId, appraised.appraisalId);
  assert.deepEqual(replayed.record.evidenceIds, [evidenceId]);
  assert.equal(harness.repo.findRecords({}).length, 1);
  assert.equal(harness.repo.findAppraisals({}).length, 1);

  // --- 5. recall hits + files, read -------------------------------------------------
  const recalled = await harness.handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.equal(recalled.ok, true);
  assert.deepEqual(recalled.errors, []);
  assert.equal(recalled.topK, 5);
  assert.ok(recalled.hits.length >= 1);
  const hit = recalled.hits.find((entry) => entry.record.id === recordId);
  assert.ok(hit);
  assert.equal(hit.record.id, recordId);
  assert.equal(typeof hit.matchedWhy, 'string');
  assert.ok(hit.matchedWhy.includes('渡鸦'));
  assert.ok(hit.matchedTerms.includes('渡鸦'));
  assert.equal(hit.record.state, 'provisional');
  assert.ok(recalled.questions.some((item) => item.question.id === opened.questionId));
  const file = recalled.files.find((entry) => entry.id === recordId);
  assert.ok(file);
  assert.equal(file.provider, 'associative-memory-provider');
  assert.equal(file.recordId, recordId);
  assert.ok(file.content.includes(`来源：记忆记录 ${recordId}`));
  assert.ok(file.content.includes('不确定：'));

  const read = harness.handle.read({ ...scope, id: recordId });
  assert.ok(read);
  assert.equal(read.ref.id, recordId);
  assert.equal(read.record.id, recordId);
  assert.equal(read.source.provider, 'associative-memory-provider');
  assert.ok(read.body.includes(`来源：记忆记录 ${recordId}`));
  assert.ok(read.body.includes('不确定：'));
  assert.equal(harness.handle.read({ ...scope, id: 'no-such-record' }), null);

  // --- 6. real recall -> handle.internal.projectForStep (source + limits) ------
  const firstProjection = await harness.handle.internal.projectForStep({
    sessionId: SESSION,
    query: '渡鸦',
    turnId: 'm1exit-turn-1',
    projection: { turnId: 'm1exit-turn-1', sections: [], context: [] },
  });
  assert.equal(firstProjection.ok, true);
  assert.equal(firstProjection.mode, 'mixed');
  assert.equal(firstProjection.turnId, 'm1exit-turn-1');
  assert.ok(firstProjection.clues.length >= 1);
  const recordClue = firstProjection.clues.find(
    (clue) => clue.kind === 'record' && clue.id === recordId,
  );
  assert.ok(recordClue);
  assert.equal(recordClue.source.provider, 'associative-memory-provider');
  assert.equal(recordClue.source.kind, 'MemoryRecord');
  assert.equal(recordClue.source.recordId, recordId);
  assert.equal(recordClue.source.fromQuestionId, opened.questionId);
  assert.ok(Array.isArray(recordClue.source.evidenceIds));
  assert.equal(typeof recordClue.uncertainty, 'string');
  assert.ok(recordClue.uncertainty.includes('confidence'));
  assert.ok(firstProjection.text.startsWith(PROVIDER_CLUE_MARKER));
  assert.ok(firstProjection.text.includes(`来源：记忆记录 ${recordId}`));
  assert.ok(firstProjection.text.includes('不确定：'));
  assert.ok(firstProjection.text.length <= 1200);
  assert.ok(firstProjection.clues.filter((clue) => clue.kind === 'question').length <= 1);
  assert.ok(firstProjection.shownRecordIds.includes(recordId));
  assert.deepEqual(firstProjection.errors, []);

  const sameTurn = await harness.handle.internal.projectForStep({
    sessionId: SESSION,
    query: '渡鸦',
    turnId: 'm1exit-turn-1',
    projection: { turnId: 'm1exit-turn-1', sections: [], context: [] },
  });
  assert.equal(sameTurn.ok, true);
  assert.deepEqual(sameTurn.clues, []);
  assert.equal(sameTurn.text, '');

  const nextTurn = await harness.handle.internal.projectForStep({
    sessionId: SESSION,
    query: '渡鸦',
    turnId: 'm1exit-turn-2',
    projection: { turnId: 'm1exit-turn-2', sections: [], context: [] },
  });
  assert.equal(nextTurn.ok, true);
  assert.ok(nextTurn.clues.some((clue) => clue.kind === 'record' && clue.id === recordId));

  // hard output cap: text never exceeds the caller's maxChars
  const capped = await harness.handle.internal.projectForStep({
    sessionId: SESSION,
    query: '渡鸦',
    turnId: 'm1exit-turn-cap',
    maxChars: 90,
    projection: { turnId: 'm1exit-turn-cap', sections: [], context: [] },
  });
  assert.equal(capped.ok, true);
  assert.ok(capped.text.length <= 90);
  assert.equal(capped.text, '');
  assert.deepEqual(capped.clues, []);
  assert.equal(capped.truncated, true);

  // --- 7. control: list + whyRemembered shows question→appraisal→record ------
  const control = harness.handle.internal.control;
  assert.ok(control);
  const listed = control.list(scope);
  assert.equal(listed.ok, true);
  const summary = listed.records.find((row) => row.id === recordId);
  assert.ok(summary);
  assert.equal(summary.state, 'provisional');
  assert.equal(summary.fromQuestionId, opened.questionId);
  assert.equal(summary.source.questionId, opened.questionId);
  assert.deepEqual(summary.source.evidenceIds, [evidenceId]);
  assert.equal(summary.source.evidence[0].id, evidenceId);
  const why = control.whyRemembered({ ...scope, recordId });
  assert.equal(why.ok, true);
  assert.equal(why.recordId, recordId);
  assert.equal(why.question.id, opened.questionId);
  assert.equal(why.appraisal.id, appraised.appraisalId);
  assert.equal(why.appraisal.recordId, recordId);
  assert.equal(why.appraisal.questionId, opened.questionId);
  assert.equal(why.evidence.length, 1);
  assert.deepEqual(why.evidenceIds, [evidenceId]);
  assert.deepEqual(
    why.chain.map((item) => item.kind),
    ['question', 'appraisal', 'evidence', 'record'],
  );

  // --- 8. pause hides recall/read (still listed, no touch); resume restores ----
  const beforePause = harness.repo.getRecord(recordId);
  const auditsBeforePause = harness.repo.findAudits({}).length;
  const paused = control.pauseRecord({ ...scope, opKey: 'm1exit-pause-1', recordId });
  assert.equal(paused.ok, true);
  assert.equal(paused.changed, true);
  assert.equal(paused.recordId, recordId);
  const afterPause = harness.repo.getRecord(recordId);
  assert.equal(afterPause.paused, true);
  assert.deepEqual(closeup(afterPause), closeup(beforePause));
  assert.equal(harness.repo.findAudits({}).length, auditsBeforePause + 1);
  assert.equal(harness.repo.findTouches({}).length, 0);
  const pausedRecall = await harness.handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.equal(pausedRecall.ok, true);
  assert.equal(pausedRecall.hits.some((entry) => entry.record.id === recordId), false);
  assert.equal(pausedRecall.files.some((entry) => entry.id === recordId), false);
  assert.equal(harness.handle.read({ ...scope, id: recordId }), null);
  assert.ok(control.list(scope).records.some((row) => row.id === recordId && row.paused === true));

  const resumed = control.resumeRecord({ ...scope, opKey: 'm1exit-resume-1', recordId });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.changed, true);
  const afterResume = harness.repo.getRecord(recordId);
  assert.equal(afterResume.paused, false);
  assert.deepEqual(closeup(afterResume), closeup(beforePause));
  const resumedRecall = await harness.handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.ok(resumedRecall.hits.some((entry) => entry.record.id === recordId));
  assert.ok(harness.handle.read({ ...scope, id: recordId }));

  // --- 9. DoNotMention add hides without delete; revoke restores ---------------
  const dnm = control.addDoNotMention({
    ...scope,
    opKey: 'm1exit-dnm-add',
    scope: OWNER,
    target: { kind: 'record', ref: recordId },
  });
  assert.equal(dnm.ok, true);
  assert.equal(dnm.changed, true);
  assert.ok(dnm.doNotMentionId);
  assert.equal(dnm.doNotMention.state, 'active');
  const dnmRecall = await harness.handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.equal(dnmRecall.hits.some((entry) => entry.record.id === recordId), false);
  assert.equal(harness.handle.read({ ...scope, id: recordId }), null);
  assert.equal(harness.repo.getRecord(recordId).state, 'provisional');
  assert.equal(harness.repo.getRecord(recordId).paused, false);
  assert.equal(harness.repo.getTombstone(recordId), null);
  const revoked = control.revokeDoNotMention({
    ...scope,
    opKey: 'm1exit-dnm-revoke',
    id: dnm.doNotMentionId,
  });
  assert.equal(revoked.ok, true);
  assert.equal(revoked.changed, true);
  assert.equal(harness.repo.getDoNotMention(dnm.doNotMentionId).state, 'revoked');
  const visibleAgain = await harness.handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.ok(visibleAgain.hits.some((entry) => entry.record.id === recordId));
  assert.ok(harness.handle.read({ ...scope, id: recordId }));

  // --- 10. global pause blocks automatic recall/read/write, control still works -
  const globallyPaused = control.pauseGlobal({ ...scope, opKey: 'm1exit-global-pause' });
  assert.equal(globallyPaused.ok, true);
  assert.equal(globallyPaused.paused, true);
  assert.equal(globallyPaused.changed, true);
  assert.equal(harness.repo.getMeta(GLOBAL_PAUSE_META_KEY), '1');
  const blockedRecall = await harness.handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.equal(blockedRecall.ok, false);
  assert.deepEqual(blockedRecall.hits, []);
  assert.deepEqual(blockedRecall.files, []);
  assert.deepEqual(blockedRecall.errors, ['NOT_OWNER']);
  assert.equal(harness.handle.read({ ...scope, id: recordId }), null);
  const blockedProjection = await harness.handle.internal.projectForStep({
    sessionId: SESSION,
    query: '渡鸦',
    turnId: 'm1exit-turn-global-paused',
    projection: { turnId: 'm1exit-turn-global-paused', sections: [], context: [] },
  });
  assert.equal(blockedProjection.ok, false);
  assert.equal(blockedProjection.code, 'NOT_OWNER');
  assert.deepEqual(blockedProjection.clues, []);
  assert.equal(blockedProjection.text, '');
  const questionsBeforeBlockedWrite = harness.repo.findQuestions({}).length;
  const blockedWrite = harness.handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: 'm1exit-global-blocked-open',
      herWords: '暂停时不该开新问题。',
      whyInteresting: '验证全局暂停',
      gap: { missing: '暂停时的新缺口' },
      whyNow: WHY_NOW,
    },
  });
  assert.equal(blockedWrite.ok, false);
  assert.equal(blockedWrite.code, CONTROL_CODES.NOT_OWNER);
  assert.equal(harness.repo.getIdempotency('m1exit-global-blocked-open'), null);
  assert.equal(harness.repo.findQuestions({}).length, questionsBeforeBlockedWrite);
  assert.equal(control.list(scope).ok, true);
  assert.equal(control.whyRemembered({ ...scope, recordId }).ok, true);
  const globallyResumed = control.resumeGlobal({ ...scope, opKey: 'm1exit-global-resume' });
  assert.equal(globallyResumed.ok, true);
  assert.equal(globallyResumed.paused, false);
  assert.equal(harness.repo.getMeta(GLOBAL_PAUSE_META_KEY), '0');
  assert.ok((await harness.handle.recall({ ...scope, query: '渡鸦', topK: 5 }))
    .hits.some((entry) => entry.record.id === recordId));

  // --- 11. record_anchor through provider: anchor provenance, no appraisal -----
  const anchor = harness.handle.write({
    ...scope,
    action: 'record_anchor',
    request: {
      opKey: 'm1exit-anchor-1',
      gist: ANCHOR_GIST,
      herWords: '周末上午不要提醒我开会。',
      kind: 'semantic',
      domain: 'self',
      anchorKind: 'preference',
      anchorSourceRef: ANCHOR_SOURCE_REF,
      ownerConfirmed: true,
      reviewAt: REVIEW_AT,
    },
  });
  assert.equal(anchor.ok, true, JSON.stringify(anchor));
  assert.equal(anchor.entry, 'anchor');
  assert.equal(anchor.replayed, false);
  assert.ok(anchor.recordId);
  const anchorId = anchor.recordId;
  const anchorRecord = harness.repo.getRecord(anchorId);
  assert.equal(anchorRecord.entry, 'anchor');
  assert.equal(anchorRecord.anchorKind, 'preference');
  assert.equal(anchorRecord.anchorSourceRef, ANCHOR_SOURCE_REF);
  assert.equal(anchorRecord.ownerConfirmed, true);
  assert.equal(anchorRecord.reviewAt, REVIEW_AT);
  assert.equal(anchorRecord.fromQuestionId, null);
  assert.equal(anchorRecord.state, 'provisional');
  assert.equal(anchorRecord.confidence, 0.7);
  const anchorWhy = control.whyRemembered({ ...scope, recordId: anchorId });
  assert.equal(anchorWhy.ok, true);
  assert.equal(anchorWhy.anchor.anchorKind, 'preference');
  assert.equal(anchorWhy.anchor.anchorSourceRef, ANCHOR_SOURCE_REF);
  assert.deepEqual(anchorWhy.chain.map((item) => item.kind), ['anchor', 'record']);

  // --- 12. 50 recalls + 50 real projectForStep calls change nothing ----------
  const fiftyBefore = harness.repo.findRecords({});
  const touchesBeforeFifty = harness.repo.findTouches({}).length;
  const auditsBeforeFifty = harness.repo.findAudits({}).length;
  const metaBeforeFifty = harness.repo.listMeta();
  const mainBeforeFifty = fiftyBefore.find((row) => row.id === recordId);
  assert.equal(mainBeforeFifty.lastTouchedAt, NOW);
  assert.equal(mainBeforeFifty.touchCount, 0);
  assert.equal(mainBeforeFifty.curiosityState, 'fresh');
  let shownClues = 0;
  for (let index = 0; index < 50; index += 1) {
    const recalledForFifty = await harness.handle.recall({ ...scope, query: '渡鸦', topK: 5 });
    assert.equal(recalledForFifty.ok, true);
    assert.ok(recalledForFifty.hits.length >= 1);
    const turnId = `m1exit-fifty-${index}`;
    const projection = await harness.handle.internal.projectForStep({
      sessionId: SESSION,
      query: '渡鸦',
      mode: ['companion', 'task', 'mixed'][index % 3],
      turnId,
      projection: { turnId, sections: [], context: [] },
    });
    assert.equal(projection.ok, true);
    assert.ok(projection.clues.length >= 1);
    shownClues += projection.clues.length;
  }
  assert.ok(shownClues >= 50);
  assert.deepEqual(harness.repo.findRecords({}), fiftyBefore);
  assert.equal(harness.repo.findTouches({}).length, touchesBeforeFifty);
  assert.equal(harness.repo.findAudits({}).length, auditsBeforeFifty);
  assert.deepEqual(harness.repo.listMeta(), metaBeforeFifty);

  // --- 13. sensitive appraise -> pending card only, no record/appraisal ------
  const sensitiveOpen = harness.handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: 'm1exit-sensitive-open',
      herWords: '人为什么会做梦？我想弄清楚梦是怎么来的。',
      whyInteresting: '我想知道梦是怎么来的',
      gap: { known: ['人人都会做梦'], missing: '梦从哪里来' },
      whyNow: WHY_NOW,
    },
  });
  assert.equal(sensitiveOpen.ok, true, JSON.stringify(sensitiveOpen));
  const recordsBeforeSensitive = harness.repo.findRecords({}).length;
  const appraisalsBeforeSensitive = harness.repo.findAppraisals({}).length;
  const staged = harness.handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: {
      opKey: 'm1exit-sensitive-appraise',
      questionId: sensitiveOpen.questionId,
      herWords: SENSITIVE_WORDS,
      curious: true,
      decision: 'commit',
      candidate: { kind: 'semantic', gist: SENSITIVE_GIST },
    },
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.pending, true);
  assert.equal(staged.status, 'pending');
  assert.ok(staged.cardId);
  assert.equal(staged.recordId, undefined);
  assert.equal(harness.repo.findRecords({}).length, recordsBeforeSensitive);
  assert.equal(harness.repo.findAppraisals({}).length, appraisalsBeforeSensitive);
  assert.equal(harness.repo.findAppraisals({ questionId: sensitiveOpen.questionId }).length, 0);
  const sensitiveHidden = await harness.handle.recall({
    ...scope,
    query: '焦虑 失眠 情绪',
    topK: 5,
  });
  assert.equal(sensitiveHidden.ok, true);
  assert.equal(sensitiveHidden.hits.length, 0);
  assert.equal(sensitiveHidden.files.length, 0);
  const pendingCards = control.listSensitiveCards(scope);
  assert.equal(pendingCards.ok, true);
  assert.equal(pendingCards.count, 1);
  assert.equal(pendingCards.cards[0].id, staged.cardId);
  assert.equal(pendingCards.cards[0].status, 'pending');
  assert.equal(control.listSensitiveCards({ ...scope, status: 'pending' }).count, 1);

  // --- 14. owner accept writes the record; recall/read see it -----------------
  const accepted = control.resolveSensitiveCard({
    ...scope,
    cardId: staged.cardId,
    action: 'accept',
    opKey: 'm1exit-sensitive-accept',
  });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.replayed, false);
  assert.ok(accepted.recordId);
  const sensitiveRecordId = accepted.recordId;
  assert.equal(harness.repo.findRecords({}).length, recordsBeforeSensitive + 1);
  const sensitiveRecord = harness.repo.getRecord(sensitiveRecordId);
  assert.equal(sensitiveRecord.entry, 'curiosity');
  assert.equal(sensitiveRecord.herWords, SENSITIVE_WORDS);
  assert.equal(sensitiveRecord.gist, SENSITIVE_GIST);
  assert.equal(sensitiveRecord.fromQuestionId, sensitiveOpen.questionId);
  assert.notEqual(sensitiveRecord.sensitivity, 'none');
  assert.equal(harness.repo.findAppraisals({ questionId: sensitiveOpen.questionId }).length, 1);
  const sensitiveRecall = await harness.handle.recall({
    ...scope,
    query: '焦虑 失眠 情绪',
    topK: 5,
  });
  assert.equal(sensitiveRecall.ok, true);
  assert.ok(sensitiveRecall.hits.some((entry) => entry.record.id === sensitiveRecordId));
  const sensitiveRead = harness.handle.read({ ...scope, id: sensitiveRecordId });
  assert.ok(sensitiveRead);
  assert.equal(sensitiveRead.ref.id, sensitiveRecordId);
  assert.equal(control.listSensitiveCards({ ...scope, status: 'accepted' }).count, 1);
  assert.equal(control.listSensitiveCards({ ...scope, status: 'pending' }).count, 0);

  // A second sensitive card is left pending across the restart (am_meta only).
  const pendingOpen = harness.handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: 'm1exit-pending-open-2',
      herWords: '为什么人会忘记自己做过的梦？',
      whyInteresting: '我想知道遗忘和梦的关系',
      gap: { known: ['梦会被忘记'], missing: '遗忘发生在什么时候' },
      whyNow: WHY_NOW,
    },
  });
  assert.equal(pendingOpen.ok, true, JSON.stringify(pendingOpen));
  const stagedPending = harness.handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: {
      opKey: 'm1exit-sensitive-pending-2',
      questionId: pendingOpen.questionId,
      herWords: SENSITIVE_WORDS,
      curious: true,
      decision: 'commit',
      candidate: { kind: 'semantic', gist: SENSITIVE_GIST },
    },
  });
  assert.equal(stagedPending.ok, true, JSON.stringify(stagedPending));
  assert.equal(stagedPending.pending, true);
  assert.ok(stagedPending.cardId);
  const pendingCardId = stagedPending.cardId;
  assert.notEqual(pendingCardId, staged.cardId);
  assert.equal(harness.repo.findRecords({}).length, recordsBeforeSensitive + 1);
  assert.equal(control.listSensitiveCards({ ...scope, status: 'pending' }).count, 1);
  assert.equal(control.listSensitiveCards({ ...scope, status: 'accepted' }).count, 1);

  // --- 15. two more genuine curiosity records for pause/delete persistence ---
  function addCuriosityRecord(tag, herWords, whyInteresting, gist) {
    const openedExtra = harness.handle.write({
      ...scope,
      action: 'open_question',
      request: {
        opKey: `m1exit-${tag}-open`,
        herWords,
        whyInteresting,
        gap: { known: [], missing: `关于${tag}的缺口` },
        whyNow: WHY_NOW,
      },
    });
    assert.equal(openedExtra.ok, true, JSON.stringify(openedExtra));
    const appraisedExtra = harness.handle.write({
      ...scope,
      action: 'appraise_and_commit',
      request: {
        opKey: `m1exit-${tag}-appraise`,
        questionId: openedExtra.questionId,
        herWords: `她关于${tag}的原话`,
        curious: true,
        decision: 'commit',
        candidate: { kind: 'semantic', gist },
      },
    });
    assert.equal(appraisedExtra.ok, true, JSON.stringify(appraisedExtra));
    return appraisedExtra.recordId;
  }

  const pausedRecordId = addCuriosityRecord(
    'tide',
    '潮汐为什么一天有两次呢？',
    '我想知道潮汐的节律',
    '潮汐主要由月球引力引起，一天大约有两次。',
  );
  const deletedRecordId = addCuriosityRecord(
    'bees',
    '蜜蜂为什么会跳八字舞？',
    '我想知道蜜蜂怎么沟通',
    '蜜蜂用八字舞告诉同伴蜜源的方向。',
  );
  assert.equal(harness.repo.findRecords({}).length, 5);

  const pausedForRestart = control.pauseRecord({
    ...scope,
    opKey: 'm1exit-paused-restart',
    recordId: pausedRecordId,
  });
  assert.equal(pausedForRestart.ok, true);
  assert.equal(pausedForRestart.changed, true);
  assert.equal(harness.repo.getRecord(pausedRecordId).paused, true);
  const deletedForRestart = control.delete({
    ...scope,
    opKey: 'm1exit-deleted-restart',
    recordId: deletedRecordId,
  });
  assert.equal(deletedForRestart.ok, true);
  assert.equal(deletedForRestart.state, 'forgotten');
  assert.equal(harness.repo.getRecord(deletedRecordId).state, 'forgotten');
  assert.equal(harness.repo.getTombstone(deletedRecordId).action, 'forget');

  const recordsBeforeRestart = harness.repo.findRecords({});
  assert.equal(recordsBeforeRestart.length, 5);
  const metaBeforeRestart = harness.repo.listMeta();
  const auditsBeforeRestart = harness.repo.findAudits({}).length;
  const touchesBeforeRestart = harness.repo.findTouches({}).length;
  const tombstoneBeforeRestart = harness.repo.getTombstone(deletedRecordId);
  assert.equal(tombstoneBeforeRestart.recordId, deletedRecordId);
  assert.equal(tombstoneBeforeRestart.action, 'forget');

  // --- 16. close the provider + Repository, reopen the same file -----------
  harness.provider.close();
  assert.equal(harness.handle.status().connected, false);
  assert.equal(harness.repo.isOpen, true, 'caller-supplied Repository is owned by the caller');
  harness.repo.close();
  assert.equal(harness.repo.isOpen, false);
  assert.ok(statSync(databasePath).size > 0);

  harness = openExitHarness(databasePath);
  assert.equal(harness.repo.isOpen, true);
  assert.equal(harness.handle.status().connected, true);
  assert.deepEqual(harness.repo.findRecords({}), recordsBeforeRestart);
  assert.equal(harness.repo.findTouches({}).length, touchesBeforeRestart);
  assert.equal(harness.repo.findAudits({}).length, auditsBeforeRestart);
  assert.deepEqual(harness.repo.listMeta(), metaBeforeRestart);
  assert.deepEqual(harness.repo.getTombstone(deletedRecordId), tombstoneBeforeRestart);

  // --- 17. after restart: records, evidence chain, tombstone, paused all survive -
  // First recall awaits the lazily re-created recall port (as before restart).
  const primedAfterRestart = await harness.handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.equal(primedAfterRestart.ok, true);
  assert.ok(primedAfterRestart.hits.some((entry) => entry.record.id === recordId));
  assert.equal(harness.handle.read({ ...scope, id: recordId }).ref.id, recordId);
  assert.equal(harness.handle.read({ ...scope, id: sensitiveRecordId }).ref.id, sensitiveRecordId);
  assert.equal(harness.handle.read({ ...scope, id: anchorId }).ref.id, anchorId);
  assert.equal(harness.handle.read({ ...scope, id: pausedRecordId }), null);
  assert.equal(harness.handle.read({ ...scope, id: deletedRecordId }), null);
  const whyAfterRestart = harness.handle.internal.control.whyRemembered({
    ...scope,
    recordId,
  });
  assert.equal(whyAfterRestart.ok, true);
  assert.equal(whyAfterRestart.question.id, opened.questionId);
  assert.equal(whyAfterRestart.appraisal.id, appraised.appraisalId);
  assert.deepEqual(whyAfterRestart.evidenceIds, [evidenceId]);
  assert.deepEqual(
    whyAfterRestart.chain.map((item) => item.kind),
    ['question', 'appraisal', 'evidence', 'record'],
  );
  const anchorWhyAfterRestart = harness.handle.internal.control.whyRemembered({
    ...scope,
    recordId: anchorId,
  });
  assert.equal(anchorWhyAfterRestart.ok, true);
  assert.equal(anchorWhyAfterRestart.anchor.anchorKind, 'preference');

  const pendingCardsAfterRestart = harness.handle.internal.control.listSensitiveCards({
    ...scope,
    status: 'pending',
  });
  assert.equal(pendingCardsAfterRestart.ok, true);
  assert.equal(pendingCardsAfterRestart.count, 1);
  assert.equal(pendingCardsAfterRestart.cards[0].id, pendingCardId);
  assert.equal(pendingCardsAfterRestart.cards[0].status, 'pending');

  assert.equal(harness.repo.getRecord(pausedRecordId).paused, true);
  const pausedAfterRestart = await harness.handle.recall({ ...scope, query: '潮汐', topK: 5 });
  assert.equal(pausedAfterRestart.ok, true);
  assert.equal(pausedAfterRestart.hits.some((entry) => entry.record.id === pausedRecordId), false);
  assert.ok((await harness.handle.recall({ ...scope, query: '渡鸦', topK: 5 }))
    .hits.some((entry) => entry.record.id === recordId));
  assert.equal((await harness.handle.recall({ ...scope, query: '蜜蜂 八字舞', topK: 5 }))
    .hits.some((entry) => entry.record.id === deletedRecordId), false);

  // persisted idempotency: replaying the appraise opKey after reopen writes nothing
  const replayedAfterRestart = harness.handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: { ...appraisalRequest },
  });
  assert.equal(replayedAfterRestart.ok, true);
  assert.equal(replayedAfterRestart.replayed, true);
  assert.equal(replayedAfterRestart.recordId, recordId);
  assert.equal(harness.repo.findRecords({}).length, 5);

  // paused state survives: resume brings the record back after restart
  const resumeAfterRestart = harness.handle.internal.control.resumeRecord({
    ...scope,
    opKey: 'm1exit-resume-after-restart',
    recordId: pausedRecordId,
  });
  assert.equal(resumeAfterRestart.ok, true);
  assert.equal(resumeAfterRestart.changed, true);
  assert.equal(harness.repo.getRecord(pausedRecordId).paused, false);
  assert.ok((await harness.handle.recall({ ...scope, query: '潮汐', topK: 5 }))
    .hits.some((entry) => entry.record.id === pausedRecordId));

  // --- 18. projectForStep injects a real clue again after restart -----------
  const projectionAfterRestart = await harness.handle.internal.projectForStep({
    sessionId: SESSION,
    query: '渡鸦',
    turnId: 'm1exit-turn-after-restart',
    projection: { turnId: 'm1exit-turn-after-restart', sections: [], context: [] },
  });
  assert.equal(projectionAfterRestart.ok, true);
  assert.ok(projectionAfterRestart.clues.some(
    (clue) => clue.kind === 'record' && clue.id === recordId,
  ));
  assert.ok(projectionAfterRestart.text.startsWith(PROVIDER_CLUE_MARKER));

  // --- 19. anchor visible through control and deletable after restart --------
  const controlAfterRestart = harness.handle.internal.control;
  const listAfterRestart = controlAfterRestart.list(scope);
  assert.equal(listAfterRestart.ok, true);
  assert.ok(listAfterRestart.records.some((row) => row.id === anchorId));
  assert.ok(listAfterRestart.records.some((row) => row.id === sensitiveRecordId));
  assert.equal(listAfterRestart.records.some((row) => row.id === deletedRecordId), false);
  const deletedAnchor = controlAfterRestart.delete({
    ...scope,
    opKey: 'm1exit-anchor-delete',
    recordId: anchorId,
  });
  assert.equal(deletedAnchor.ok, true);
  assert.equal(deletedAnchor.state, 'forgotten');
  assert.equal(harness.repo.getRecord(anchorId).state, 'forgotten');
  assert.ok(harness.repo.getTombstone(anchorId));
  assert.equal(harness.handle.read({ ...scope, id: anchorId }), null);
  const afterAll = controlAfterRestart.list(scope);
  assert.equal(afterAll.ok, true);
  assert.equal(afterAll.total, 3);
  assert.equal(afterAll.count, 3);
  assert.deepEqual(
    afterAll.records.map((row) => row.id).sort(),
    [recordId, sensitiveRecordId, pausedRecordId].sort(),
  );
  assert.equal(harness.repo.findTouches({}).length, 0);
});
