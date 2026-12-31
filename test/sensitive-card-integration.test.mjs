import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { createWriteService } from '../src/services/write-service.mjs';
import { createControlService, CONTROL_CODES } from '../src/services/control-service.mjs';
import { createRecallService } from '../src/services/recall-service.mjs';
import { createAssociativeMemoryProvider, PROVIDER_ID } from '../src/provider/associative-memory-provider.mjs';
import { createFakeAssociativeMemoryService } from '../src/contract/fake-associative-memory-service.mjs';
import { loadAssociativeMemoryContract } from '../src/contract/fish-contract-loader.mjs';
import { SENSITIVE_CARD_AUDIT } from '../src/services/sensitive-card.mjs';

const NOW = '2026-12-27T04:00:00.000Z';
const REVIEW_AT = '2027-01-26T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSION = 'desk-1';

const NEUTRAL_HER_WORDS = '渡鸦真的记得住人脸吗？我想知道能记多久。';
const NEUTRAL_GIST = '渡鸦能记住人脸，实验记录持续数年';
const SENSITIVE_HER_WORDS = '最近总是焦虑失眠，情绪很低落。';
const SENSITIVE_GIST = '她最近焦虑失眠，情绪低落';

const loaded = await loadAssociativeMemoryContract();
const contractTest = loaded
  ? test
  : (name, fn) => test(name, { skip: 'real fish contract missing' }, fn);

function ownerReq(extra = {}) {
  return {
    sessionId: SESSION,
    context: { channelId: OWNER_DESK },
    ...extra,
  };
}

function openQuestion(write, opKey, herWords = NEUTRAL_HER_WORDS) {
  const out = write.openQuestion({
    opKey,
    channelId: OWNER_DESK,
    herWords,
    whyInteresting: '这一轮她自己问起',
    gap: { known: [], missing: '想弄明白这件事', guesses: [] },
    whyNow: '这一轮她自己问起',
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  return out.question.id;
}

function sensitiveAppraise(questionId, opKey, overrides = {}) {
  return {
    opKey,
    questionId,
    herWords: SENSITIVE_HER_WORDS,
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: SENSITIVE_GIST },
    ...overrides,
  };
}

function neutralAppraise(questionId, opKey) {
  return {
    opKey,
    questionId,
    herWords: NEUTRAL_HER_WORDS,
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: NEUTRAL_GIST },
  };
}

function recallOwner(recall, query) {
  return recall.recall({
    sessionId: SESSION,
    context: { channelId: OWNER_DESK },
    query,
    topK: 8,
  });
}

function createHarness(t, options = {}) {
  const clock = { now: NOW };
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => clock.now });
  t.after(() => repo.close());
  let seq = 0;
  const newId = (prefix) => `${prefix}_inc${++seq}`;
  const write = createWriteService({
    store: repo,
    now: () => clock.now,
    newId,
    ...(options.sensitiveCardTtlMs === undefined
      ? {}
      : { sensitiveCardTtlMs: options.sensitiveCardTtlMs }),
    ...(options.confidencePolicy === undefined
      ? {}
      : { confidencePolicy: options.confidencePolicy }),
  });
  const control = createControlService({
    store: repo,
    now: () => clock.now,
    newId,
    sensitiveCards: write.sensitiveCards,
  });
  const recall = createRecallService({ store: repo, now: () => clock.now });
  return { clock, db, repo, write, control, recall };
}

function createFileHarness(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fm-sensitive-card-'));
  const dbPath = path.join(dir, 'memory.sqlite');
  const clock = { now: NOW };
  let seq = 0;
  const newId = (prefix) => `${prefix}_file${++seq}`;
  const repos = new Set();
  function open() {
    const repo = new Repository(dbPath, { now: () => clock.now });
    repos.add(repo);
    const write = createWriteService({ store: repo, now: () => clock.now, newId });
    const control = createControlService({
      store: repo,
      now: () => clock.now,
      newId,
      sensitiveCards: write.sensitiveCards,
    });
    const recall = createRecallService({ store: repo, now: () => clock.now });
    return { repo, write, control, recall };
  }
  t.after(() => {
    for (const repo of repos) {
      try { repo.close(); } catch { /* best-effort */ }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return { open, clock, dbPath };
}

// ---------------------------------------------------------------------------
// write-service integration: appraise gate
// ---------------------------------------------------------------------------

test('write-service gate: sensitive appraise becomes a pending card (no record/Appraisal/touch/recall); non-sensitive and gate-rejected requests are unchanged', (t) => {
  const h = createHarness(t);
  const q = openQuestion(h.write, 'gate-open-1');
  const request = sensitiveAppraise(q, 'gate-appraise-1');
  const staged = h.write.appraiseAndCommit(request);

  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.pending, true);
  assert.equal(staged.entry, 'curiosity');
  assert.ok(staged.cardId);
  assert.equal(staged.card.status, 'pending');
  assert.ok(staged.card.categories.includes('emotion'));

  // The pending card is not a MemoryRecord: no record, no Appraisal, no touch,
  // and recall cannot see it.
  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(h.repo.findAppraisals({}).length, 0);
  assert.equal(h.repo.findTouches({}).length, 0);
  const hidden = recallOwner(h.recall, '焦虑 失眠 情绪');
  assert.equal(hidden.ok, true);
  assert.equal(hidden.hits.length, 0);

  // It is visible to the owner control plane as a pending card.
  const list = h.control.listSensitiveCards(ownerReq());
  assert.equal(list.ok, true);
  assert.equal(list.count, 1);
  assert.equal(list.cards[0].id, staged.cardId);
  assert.equal(list.cards[0].status, 'pending');
  assert.equal(list.cards[0].preview.gist, SENSITIVE_GIST);
  assert.equal(h.control.listSensitiveCards(ownerReq({ status: 'pending' })).count, 1);
  assert.equal(h.control.listSensitiveCards(ownerReq({ status: 'accepted' })).count, 0);

  // The same opKey + payload dedupes onto the same pending card.
  const retry = h.write.appraiseAndCommit(request);
  assert.equal(retry.ok, true);
  assert.equal(retry.pending, true);
  assert.equal(retry.cardId, staged.cardId);
  assert.equal(retry.deduped, true);
  assert.equal(h.repo.findRecords({}).length, 0);

  // Non-sensitive write path is unchanged: one normal record, no card.
  const q2 = openQuestion(h.write, 'gate-open-2');
  const direct = h.write.appraiseAndCommit(neutralAppraise(q2, 'gate-appraise-neutral'));
  assert.equal(direct.ok, true);
  assert.equal(direct.pending, undefined);
  assert.ok(direct.recordId);
  assert.equal(h.repo.findRecords({}).length, 1);
  assert.equal(direct.record.sensitivity, 'none');

  // Explicit sensitiveCategories trigger the card even when the text is clean.
  const q3 = openQuestion(h.write, 'gate-open-3');
  const explicit = h.write.appraiseAndCommit({
    opKey: 'gate-appraise-explicit',
    questionId: q3,
    herWords: '今天阳光很好',
    curious: true,
    decision: 'commit',
    candidate: { kind: 'episodic', gist: '今天阳光很好' },
    sensitiveCategories: ['family'],
  });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.pending, true);
  assert.ok(explicit.cardId);
  assert.ok(explicit.card.categories.includes('family'));
  assert.equal(h.repo.findRecords({}).length, 1);

  // Explicit [] can NEVER clear the text cues: the same sensitive words still
  // become another pending card (classifier always runs).
  const q4 = openQuestion(h.write, 'gate-open-4');
  const emptyClaim = h.write.appraiseAndCommit({
    ...sensitiveAppraise(q4, 'gate-appraise-empty-claim'),
    sensitiveCategories: [],
  });
  assert.equal(emptyClaim.ok, true);
  assert.equal(emptyClaim.pending, true);
  assert.ok(emptyClaim.cardId);
  assert.equal(h.repo.findRecords({}).length, 1);

  // A sensitive request that the write gate would reject behaves exactly like
  // before: Appraisal is archived, NOT_CURIOUS is returned, no record, no card.
  const pendingBefore = h.control.listSensitiveCards(ownerReq({ status: 'pending' })).count;
  const appraisalsBefore = h.repo.findAppraisals({}).length;
  const q5 = openQuestion(h.write, 'gate-open-5');
  const rejected = h.write.appraiseAndCommit({
    ...sensitiveAppraise(q5, 'gate-appraise-not-curious'),
    curious: false,
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'NOT_CURIOUS');
  assert.equal(rejected.pending, undefined);
  assert.equal(h.repo.findAppraisals({}).length, appraisalsBefore + 1);
  assert.equal(h.repo.findRecords({}).length, 1);
  assert.equal(
    h.control.listSensitiveCards(ownerReq({ status: 'pending' })).count,
    pendingBefore,
  );
});

test('bypass regressions: pending stage occupies the opKey (same key+payload replays pending; changed payload is STALE); sensitiveCategories [] cannot clear text cues', (t) => {
  const h = createHarness(t);
  const q1 = openQuestion(h.write, 'bypass-open-1');
  const request = sensitiveAppraise(q1, 'bypass-op-1');
  const first = h.write.appraiseAndCommit(request);
  assert.equal(first.ok, true);
  assert.equal(first.pending, true);
  assert.equal(h.repo.findRecords({}).length, 0);

  // Same entry+opKey+payload: replays the pending card, never writes a record.
  const replay = h.write.appraiseAndCommit(request);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.pending, true);
  assert.equal(replay.cardId, first.cardId);
  assert.equal(replay.deduped, true);
  assert.equal(replay.replayed, true);
  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(h.repo.findTouches({}).length, 0);

  // Same opKey, changed payload (still sensitive) → STALE, no record.
  const changedSensitive = h.write.appraiseAndCommit({
    ...request,
    herWords: `${SENSITIVE_HER_WORDS} 再补一句。`,
  });
  assert.equal(changedSensitive.ok, false);
  assert.equal(changedSensitive.code, 'STALE');
  assert.equal(changedSensitive.pending, undefined);
  assert.equal(h.repo.findRecords({}).length, 0);

  // Same opKey, a payload that the old code treated as "non-sensitive"
  // (clean text + sensitiveCategories: []) → still STALE, never writes.
  const changedClean = h.write.appraiseAndCommit({
    ...request,
    herWords: NEUTRAL_HER_WORDS,
    candidate: { kind: 'semantic', gist: NEUTRAL_GIST },
    sensitiveCategories: [],
  });
  assert.equal(changedClean.ok, false);
  assert.equal(changedClean.code, 'STALE');
  assert.equal(changedClean.pending, undefined);
  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(h.repo.findRecords({}).length, 0);

  // First call with sensitiveCategories: [] still stages pending: explicit
  // categories can only add hits, they cannot clear the text classifier.
  const q2 = openQuestion(h.write, 'bypass-open-2');
  const emptyClaim = h.write.appraiseAndCommit({
    ...sensitiveAppraise(q2, 'bypass-op-2'),
    sensitiveCategories: [],
  });
  assert.equal(emptyClaim.ok, true, JSON.stringify(emptyClaim));
  assert.equal(emptyClaim.pending, true);
  assert.ok(emptyClaim.cardId);
  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(emptyClaim.card.categories.includes('emotion'), true);

  // Same opKey + same []-payload retry → same pending card.
  const emptyRetry = h.write.appraiseAndCommit({
    ...sensitiveAppraise(q2, 'bypass-op-2'),
    sensitiveCategories: [],
  });
  assert.equal(emptyRetry.ok, true);
  assert.equal(emptyRetry.pending, true);
  assert.equal(emptyRetry.cardId, emptyClaim.cardId);
  assert.equal(emptyRetry.replayed, true);
  assert.equal(h.repo.findRecords({}).length, 0);

  // A clean request with [] under a fresh opKey is still non-sensitive and
  // takes the ordinary write path (the union classifier adds nothing).
  const q3 = openQuestion(h.write, 'bypass-open-3');
  const clean = h.write.appraiseAndCommit({
    ...neutralAppraise(q3, 'bypass-op-3'),
    sensitiveCategories: [],
  });
  assert.equal(clean.ok, true);
  assert.equal(clean.pending, undefined);
  assert.ok(clean.recordId);
  assert.equal(h.repo.findRecords({}).length, 1);
});

test('record_anchor: a sensitive anchor is held as a pending card and accept writes the normal anchor record', (t) => {
  const h = createHarness(t);
  const sensitiveAnchor = {
    opKey: 'anchor-gate-sensitive',
    entry: 'anchor',
    anchorKind: 'safety',
    gist: '主人对青霉素过敏，需要随身带药。',
    anchorSourceRef: 'owner-msg-1',
    ownerConfirmed: true,
    reviewAt: REVIEW_AT,
  };
  const staged = h.write.recordAnchor(sensitiveAnchor);
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.pending, true);
  assert.equal(staged.entry, 'anchor');
  assert.ok(staged.card.categories.includes('health'));
  assert.equal(h.repo.findRecords({}).length, 0);

  const accepted = h.control.resolveSensitiveCard(ownerReq({
    cardId: staged.cardId,
    action: 'accept',
  }));
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.ok(accepted.recordId);
  const record = h.repo.getRecord(accepted.recordId);
  assert.equal(record.entry, 'anchor');
  assert.equal(record.anchorKind, 'safety');
  assert.equal(record.ownerConfirmed, true);
  assert.equal(record.reviewAt, REVIEW_AT);
  assert.equal(record.sensitivity, 'health');
  assert.equal(h.repo.findAppraisals({}).length, 0);

  // Non-sensitive anchors still write directly.
  const plain = h.write.recordAnchor({
    ...sensitiveAnchor,
    opKey: 'anchor-gate-plain',
    anchorKind: 'preference',
    gist: '别用太多术语',
  });
  assert.equal(plain.ok, true);
  assert.equal(plain.pending, undefined);
  assert.ok(plain.recordId);
  assert.equal(h.repo.findRecords({}).length, 2);

  // A sensitive anchor failing the anchor gate is still rejected the old way
  // (no card, no record, anchor gate code).
  const bad = h.write.recordAnchor({
    ...sensitiveAnchor,
    opKey: 'anchor-gate-bad',
    ownerConfirmed: false,
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'OWNER_CONFIRMATION_REQUIRED');
  assert.equal(bad.pending, undefined);
  assert.equal(h.repo.findRecords({}).length, 2);
});

// ---------------------------------------------------------------------------
// control-plane four buttons on write-service staged cards
// ---------------------------------------------------------------------------

test('control: owner-only list/get/resolveSensitiveCard drives accept, doNotMention, doNotRemember and delete on write-path cards', (t) => {
  const h = createHarness(t);

  // accept ----------------------------------------------------------------
  const q1 = openQuestion(h.write, 'ctl-open-1');
  const s1 = h.write.appraiseAndCommit(sensitiveAppraise(q1, 'ctl-accept'));
  assert.equal(s1.pending, true);

  // owner gate: wrong channel / missing session cannot list or resolve.
  const deniedList = h.control.listSensitiveCards({
    sessionId: 'group-1',
    context: { channelId: 'group:g1' },
  });
  assert.equal(deniedList.ok, false);
  assert.equal(deniedList.code, CONTROL_CODES.NOT_OWNER);
  const deniedResolve = h.control.resolveSensitiveCard({
    sessionId: 'desk-1',
    context: { channelId: 'group:g1' },
    cardId: s1.cardId,
    action: 'accept',
  });
  assert.equal(deniedResolve.ok, false);
  assert.equal(deniedResolve.code, CONTROL_CODES.NOT_OWNER);
  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(h.control.listSensitiveCards(ownerReq({ status: 'pending' })).count, 1);
  assert.equal(h.control.listSensitiveCards({}).code, CONTROL_CODES.NOT_OWNER);

  const got = h.control.getSensitiveCard(ownerReq({ cardId: s1.cardId }));
  assert.equal(got.ok, true);
  assert.equal(got.card.status, 'pending');
  assert.equal(h.control.getSensitiveCard(ownerReq({ id: 'missing-card' })).ok, false);

  const acceptReq = ownerReq({
    cardId: s1.cardId,
    action: 'accept',
    opKey: 'ctl-accept-op',
  });
  const accepted = h.control.resolveSensitiveCard(acceptReq);
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.status, 'accepted');
  assert.ok(accepted.recordId);
  const acceptedRecord = h.repo.getRecord(accepted.recordId);
  assert.equal(acceptedRecord.sensitivity, 'emotion');
  assert.equal(h.repo.findRecords({}).length, 1);
  // with an opKey, a transport retry of the same control request replays the
  // receipt (instead of CARD_SETTLED on the already-terminal card).
  const acceptedReplay = h.control.resolveSensitiveCard(acceptReq);
  assert.equal(acceptedReplay.ok, true, JSON.stringify(acceptedReplay));
  assert.equal(acceptedReplay.replayed, true);
  assert.equal(acceptedReplay.recordId, accepted.recordId);
  assert.equal(acceptedReplay.status, 'accepted');
  assert.equal(h.repo.findRecords({}).length, 1);
  // the normal write receipt is replayed by the same opKey/payload.
  const replay = h.write.appraiseAndCommit(sensitiveAppraise(q1, 'ctl-accept'));
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.recordId, accepted.recordId);
  assert.equal(h.repo.findRecords({}).length, 1);
  // a second click on the card is a state conflict, not a second write.
  const secondClick = h.control.resolveSensitiveCard(ownerReq({
    cardId: s1.cardId,
    action: 'accept',
  }));
  assert.equal(secondClick.ok, false);
  assert.equal(secondClick.code, 'CARD_SETTLED');
  assert.equal(h.repo.findRecords({}).length, 1);

  // doNotMention ----------------------------------------------------------
  const q2 = openQuestion(h.write, 'ctl-open-2');
  const s2 = h.write.appraiseAndCommit(sensitiveAppraise(q2, 'ctl-dnm'));
  const mentioned = h.control.resolveSensitiveCard(ownerReq({
    cardId: s2.cardId,
    action: 'doNotMention',
  }));
  assert.equal(mentioned.ok, true, JSON.stringify(mentioned));
  assert.equal(mentioned.status, 'do_not_mention');
  assert.equal(h.repo.findRecords({}).length, 2, 'DoNotMention keeps the record');
  assert.equal(h.repo.findDoNotMentions({}).length, 1);
  const dnm = h.repo.getDoNotMention(mentioned.doNotMentionId);
  assert.deepEqual(dnm.target, { kind: 'record', ref: mentioned.recordId });
  assert.equal(dnm.state, 'active');
  const hidden = recallOwner(h.recall, '焦虑 失眠 情绪');
  assert.equal(hidden.hits.some((hit) => hit.record.id === mentioned.recordId), false);
  assert.equal(
    h.recall.read({ sessionId: SESSION, context: { channelId: OWNER_DESK }, id: mentioned.recordId }),
    null,
  );
  // the other (accepted) record is still recallable; only the DNM record hides.
  assert.ok(hidden.hits.some((hit) => hit.record.id === accepted.recordId));

  // doNotRemember ---------------------------------------------------------
  const q3 = openQuestion(h.write, 'ctl-open-3');
  const req3 = sensitiveAppraise(q3, 'ctl-dnr');
  const s3 = h.write.appraiseAndCommit(req3);
  const notRemembered = h.control.resolveSensitiveCard(ownerReq({
    cardId: s3.cardId,
    action: 'doNotRemember',
  }));
  assert.equal(notRemembered.ok, true);
  assert.equal(notRemembered.status, 'do_not_remember');
  assert.equal(h.repo.findRecords({}).length, 2);
  assert.equal(h.repo.findDoNotMentions({}).length, 1);

  // delete ----------------------------------------------------------------
  const q4 = openQuestion(h.write, 'ctl-open-4');
  const req4 = sensitiveAppraise(q4, 'ctl-delete');
  const s4 = h.write.appraiseAndCommit(req4);
  const deleted = h.control.resolveSensitiveCard(ownerReq({
    cardId: s4.cardId,
    action: 'delete',
  }));
  assert.equal(deleted.ok, true);
  assert.equal(deleted.status, 'deleted');
  assert.equal(h.repo.findRecords({}).length, 2);
  assert.equal(h.control.getSensitiveCard(ownerReq({ cardId: s4.cardId })).card.preview, null);

  // dismissed cards cannot silently become writable again via the same opKey
  // and request (new logical attempts must use a new opKey and get a new card).
  const retryDnr = h.write.appraiseAndCommit(req3);
  assert.equal(retryDnr.ok, false);
  assert.equal(retryDnr.code, 'CARD_SETTLED');
  const retryDelete = h.write.appraiseAndCommit(req4);
  assert.equal(retryDelete.ok, false);
  assert.equal(retryDelete.code, 'CARD_SETTLED');
  assert.equal(h.repo.findRecords({}).length, 2);

  // audit trail covers all branches (from the card service) with no raw text.
  const actions = h.repo.findAudits({}).map((audit) => audit.action);
  for (const action of [
    SENSITIVE_CARD_AUDIT.STAGED,
    SENSITIVE_CARD_AUDIT.ACCEPTED,
    SENSITIVE_CARD_AUDIT.DO_NOT_MENTION,
    SENSITIVE_CARD_AUDIT.DO_NOT_REMEMBER,
    SENSITIVE_CARD_AUDIT.DELETED,
  ]) {
    assert.ok(actions.includes(action), action);
  }
  assert.equal(JSON.stringify(h.repo.findAudits({})).includes(SENSITIVE_HER_WORDS), false);

  const allCards = h.control.listSensitiveCards(ownerReq());
  assert.equal(allCards.count, 4);
  assert.equal(h.control.listSensitiveCards(ownerReq({ status: 'accepted' })).count, 1);
  assert.equal(h.control.listSensitiveCards(ownerReq({ status: 'pending' })).count, 0);
  assert.equal(h.control.listSensitiveCards(ownerReq({ entry: 'anchor' })).count, 0);
});

// ---------------------------------------------------------------------------
// TTL
// ---------------------------------------------------------------------------

test('TTL integration: pending card expires, same opKey cannot write afterwards, draft is scrubbed', (t) => {
  const h = createHarness(t, { sensitiveCardTtlMs: 1000 });
  const q = openQuestion(h.write, 'ttl-open-1');
  const request = sensitiveAppraise(q, 'ttl-appraise-1');
  const staged = h.write.appraiseAndCommit(request);
  assert.equal(staged.pending, true);
  const card = h.write.sensitiveCards.getCard(staged.cardId);
  assert.equal(Date.parse(card.expiresAt) - Date.parse(NOW), 1000);

  h.clock.now = new Date(Date.parse(NOW) + 999).toISOString();
  assert.equal(h.write.sensitiveCards.getCard(staged.cardId).status, 'pending');

  h.clock.now = new Date(Date.parse(NOW) + 1000).toISOString();
  const swept = h.write.sensitiveCards.sweepExpired();
  assert.equal(swept.ok, true);
  assert.deepEqual(swept.expired, [staged.cardId]);
  assert.equal(h.write.sensitiveCards.getCard(staged.cardId).status, 'expired');

  const after = h.write.appraiseAndCommit(request);
  assert.equal(after.ok, false);
  assert.equal(after.code, 'CARD_EXPIRED');
  assert.equal(after.pending, false);
  assert.equal(after.status, 'expired');
  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(h.repo.findTouches({}).length, 0);
  assert.equal(
    h.control.getSensitiveCard(ownerReq({ cardId: staged.cardId })).card.status,
    'expired',
  );
  const resolve = h.control.resolveSensitiveCard(ownerReq({
    cardId: staged.cardId,
    action: 'accept',
  }));
  assert.equal(resolve.ok, false);
  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(JSON.stringify(h.repo.listMeta()).includes(SENSITIVE_HER_WORDS), false);
  assert.ok(h.repo.findAudits({}).some((a) => a.action === SENSITIVE_CARD_AUDIT.EXPIRED));
});

// ---------------------------------------------------------------------------
// temporary-file SQLite: restart persistence
// ---------------------------------------------------------------------------

test('restart: a pending card survives close/reopen and stays pending (not auto-written); accept still writes', (t) => {
  const f = createFileHarness(t);
  let h = f.open();
  const q = openQuestion(h.write, 'restart-open-1');
  const request = sensitiveAppraise(q, 'restart-appraise-1');
  const staged = h.write.appraiseAndCommit(request);
  assert.equal(staged.pending, true);
  assert.equal(h.repo.findRecords({}).length, 0);
  h.repo.close();

  h = f.open();
  assert.equal(h.repo.findRecords({}).length, 0);
  const list = h.control.listSensitiveCards(ownerReq());
  assert.equal(list.ok, true);
  assert.equal(list.count, 1);
  assert.equal(list.cards[0].id, staged.cardId);
  assert.equal(list.cards[0].status, 'pending');

  // Re-running the same write after restart must still see the pending card,
  // not silently write the record.
  const retry = h.write.appraiseAndCommit(request);
  assert.equal(retry.ok, true);
  assert.equal(retry.pending, true);
  assert.equal(retry.cardId, staged.cardId);
  assert.equal(h.repo.findRecords({}).length, 0);

  const accepted = h.control.resolveSensitiveCard(ownerReq({
    cardId: staged.cardId,
    action: 'accept',
  }));
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.ok(accepted.recordId);
  assert.equal(h.repo.findRecords({}).length, 1);
  h.repo.close();
});

test('restart: doNotRemember/delete stay dismissed; the same opKey never writes; drafts are not retained in am_meta', (t) => {
  const f = createFileHarness(t);
  let h = f.open();

  const q1 = openQuestion(h.write, 'restart-open-2');
  const req1 = sensitiveAppraise(q1, 'restart-dnr');
  const s1 = h.write.appraiseAndCommit(req1);
  assert.equal(
    h.control.resolveSensitiveCard(ownerReq({ cardId: s1.cardId, action: 'doNotRemember' })).ok,
    true,
  );

  const q2 = openQuestion(h.write, 'restart-open-3');
  const req2 = sensitiveAppraise(q2, 'restart-delete');
  const s2 = h.write.appraiseAndCommit(req2);
  assert.equal(
    h.control.resolveSensitiveCard(ownerReq({ cardId: s2.cardId, action: 'delete' })).ok,
    true,
  );
  h.repo.close();

  h = f.open();
  const after1 = h.write.appraiseAndCommit(req1);
  assert.equal(after1.ok, false);
  assert.equal(after1.code, 'CARD_SETTLED');
  assert.equal(after1.pending, false);
  const after2 = h.write.appraiseAndCommit(req2);
  assert.equal(after2.ok, false);
  assert.equal(after2.code, 'CARD_SETTLED');
  assert.equal(h.repo.findRecords({}).length, 0);

  const list = h.control.listSensitiveCards(ownerReq());
  assert.equal(list.count, 2);
  const statuses = list.cards.map((card) => card.status).sort();
  assert.deepEqual(statuses, ['deleted', 'do_not_remember']);
  assert.equal(JSON.stringify(h.repo.listMeta()).includes(SENSITIVE_HER_WORDS), false);
  assert.equal(JSON.stringify(h.repo.listMeta()).includes(SENSITIVE_GIST), false);
  h.repo.close();
});

// ---------------------------------------------------------------------------
// full provider handle wiring: handle.write -> pending; handle.internal.control
// ---------------------------------------------------------------------------

const WIRED_SESSIONS = [
  { id: SESSION, channelId: OWNER_DESK },
  { id: 'group-1', channelId: 'group:g1' },
];

contractTest('provider wiring: handle.write stages sensitive appraise; handle.internal.control lists and resolves it (Session Gate gated)', async (t) => {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  let seq = 0;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => NOW,
    newId: (prefix) => `${prefix}_pw${++seq}`,
  });
  const service = await createFakeAssociativeMemoryService({
    loaded,
    ownerId: 'sensitive-wiring-owner',
    sessions: WIRED_SESSIONS,
  });
  const unregister = service.registerProvider(provider);
  t.after(() => unregister());
  const handle = service.connect(PROVIDER_ID);
  const descriptor = service.descriptorFor(PROVIDER_ID);
  const requested = descriptor.requestConnection({ enabled: true });
  assert.equal(service.confirmConnectionByOwner(requested.requestId).ok, true);
  assert.equal(handle.bindSession(SESSION, { channelId: OWNER_DESK }).ok, true);

  const scope = { sessionId: SESSION, context: { channelId: OWNER_DESK } };
  const opened = handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: 'pw-open',
      herWords: NEUTRAL_HER_WORDS,
      whyInteresting: '这一轮她自己问起',
      gap: { missing: '能记多久' },
      whyNow: '这一轮她自己问起',
    },
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));

  const appraiseRequest = {
    opKey: 'pw-appraise',
    questionId: opened.questionId,
    herWords: SENSITIVE_HER_WORDS,
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: SENSITIVE_GIST },
  };
  const staged = handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: appraiseRequest,
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.pending, true);
  assert.ok(staged.cardId);
  assert.equal(repo.findRecords({}).length, 0);

  // handle.write retry: same opKey+payload replays the pending card; a changed
  // payload (including adding sensitiveCategories: []) is STALE and writes no
  // record. The pending stage occupied the write opKey.
  const handleReplay = handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: appraiseRequest,
  });
  assert.equal(handleReplay.ok, true, JSON.stringify(handleReplay));
  assert.equal(handleReplay.pending, true);
  assert.equal(handleReplay.cardId, staged.cardId);
  assert.equal(repo.findRecords({}).length, 0);
  const handleChanged = handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: {
      ...appraiseRequest,
      herWords: NEUTRAL_HER_WORDS,
      candidate: { kind: 'semantic', gist: NEUTRAL_GIST },
      sensitiveCategories: [],
    },
  });
  assert.equal(handleChanged.ok, false);
  assert.equal(handleChanged.code, 'STALE');
  assert.equal(repo.findRecords({}).length, 0);

  const hidden = await handle.recall({ ...scope, query: '焦虑 失眠 情绪', topK: 5 });
  assert.equal(hidden.hits.length, 0);

  const control = handle.internal.control;
  assert.equal(typeof control.listSensitiveCards, 'function');
  const listed = control.listSensitiveCards(scope);
  assert.equal(listed.ok, true);
  assert.equal(listed.count, 1);
  assert.equal(listed.cards[0].id, staged.cardId);
  assert.equal(listed.cards[0].status, 'pending');
  const denied = control.listSensitiveCards({
    sessionId: 'group-1',
    context: { channelId: 'group:g1' },
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, CONTROL_CODES.NOT_OWNER);

  const accepted = control.resolveSensitiveCard({
    ...scope,
    cardId: staged.cardId,
    action: 'accept',
  });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.ok(accepted.recordId);
  assert.equal(repo.findRecords({}).length, 1);

  // First call with sensitiveCategories: [] under a fresh opKey still stages
  // pending: [] cannot clear the text classifier.
  const emptyFirst = handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: { ...appraiseRequest, opKey: 'pw-appraise-empty', sensitiveCategories: [] },
  });
  assert.equal(emptyFirst.ok, true, JSON.stringify(emptyFirst));
  assert.equal(emptyFirst.pending, true);
  assert.ok(emptyFirst.cardId);
  assert.equal(repo.findRecords({}).length, 1);

  const recalled = await handle.recall({ ...scope, query: '焦虑 失眠 情绪', topK: 5 });
  assert.ok(recalled.hits.some((hit) => hit.record.id === accepted.recordId));
});

// ---------------------------------------------------------------------------
// round-4 bug-hunter regressions
// ---------------------------------------------------------------------------

test('round4 regression: global pause blocks direct appraise staging (no card/audit/opKey); a paused resolve failure is not cached and resume lets the same opKey succeed', (t) => {
  const h = createHarness(t);
  const q = openQuestion(h.write, 'r4-pause-open');
  assert.equal(h.control.pauseGlobal(ownerReq({ opKey: 'r4-pause-global' })).ok, true);
  const auditsBefore = h.repo.findAudits({}).length;

  const blocked = h.write.appraiseAndCommit(sensitiveAppraise(q, 'r4-pause-appraise'));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'NOT_OWNER');
  assert.equal(blocked.pending, undefined);
  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(h.control.listSensitiveCards(ownerReq({ pending: true })).count, 0);
  assert.equal(h.repo.findAudits({}).length, auditsBefore);
  assert.equal(h.repo.getIdempotency('r4-pause-appraise'), null);

  // resume → the same (still unused) opKey stages a pending card
  assert.equal(h.control.resumeGlobal(ownerReq({ opKey: 'r4-resume-global' })).ok, true);
  const staged = h.write.appraiseAndCommit(sensitiveAppraise(q, 'r4-pause-appraise'));
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.pending, true);

  // pause again: resolve hits NOT_OWNER from the write gate. This recoverable
  // failure must not be cached under the control opKey.
  assert.equal(h.control.pauseGlobal(ownerReq({ opKey: 'r4-pause-global-2' })).ok, true);
  const resolveRequest = ownerReq({
    cardId: staged.cardId,
    action: 'accept',
    opKey: 'r4-paused-resolve',
  });
  const pausedResolve = h.control.resolveSensitiveCard(resolveRequest);
  assert.equal(pausedResolve.ok, false);
  assert.equal(pausedResolve.code, 'NOT_OWNER');
  assert.equal(pausedResolve.replayed, false);
  assert.equal(h.repo.getIdempotency('r4-paused-resolve'), null);
  assert.equal(h.repo.findRecords({}).length, 0);

  // resume → same opKey succeeds (no replayed:true cached NOT_OWNER).
  assert.equal(h.control.resumeGlobal(ownerReq({ opKey: 'r4-resume-global-2' })).ok, true);
  const accepted = h.control.resolveSensitiveCard(resolveRequest);
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.replayed, false);
  assert.ok(accepted.recordId);
  assert.equal(h.repo.findRecords({}).length, 1);
});

test('round4 regression: resolveSensitiveCard opKey does not cache a retryable UNAVAILABLE confidence failure', (t) => {
  const state = { fail: true, calls: 0 };
  const h = createHarness(t, {
    confidencePolicy: () => {
      state.calls += 1;
      if (state.fail) throw new Error('transient confidence outage');
      return { confidence: 0.8, recommendedState: 'provisional' };
    },
  });
  const q = openQuestion(h.write, 'r4-avail-open');
  const staged = h.write.appraiseAndCommit(sensitiveAppraise(q, 'r4-avail-appraise'));
  assert.equal(staged.pending, true);
  assert.equal(state.calls, 0, 'staging must not call the confidence policy');

  const resolveRequest = ownerReq({
    cardId: staged.cardId,
    action: 'accept',
    opKey: 'r4-avail-resolve',
  });
  const first = h.control.resolveSensitiveCard(resolveRequest);
  assert.equal(first.ok, false);
  assert.equal(first.code, 'UNAVAILABLE');
  assert.equal(first.replayed, false);
  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(h.repo.getIdempotency('r4-avail-resolve'), null);

  state.fail = false;
  const retry = h.control.resolveSensitiveCard(resolveRequest);
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(retry.replayed, false);
  assert.ok(retry.recordId);
  assert.equal(h.repo.findRecords({}).length, 1);
});

test('round4 regression: unknown sensitiveCategories label is visible only on the pending card and scrubbed from meta/audit on delete and TTL expiry', (t) => {
  const h = createHarness(t);
  const raw = '抑郁症诊断书与身份证号110101199001011234';
  const q = openQuestion(h.write, 'r4-raw-open');
  const staged = h.write.appraiseAndCommit({
    ...sensitiveAppraise(q, 'r4-raw-appraise'),
    herWords: '今天阳光很好',
    candidate: { kind: 'semantic', gist: '今天天气不错' },
    sensitiveCategories: [raw],
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.pending, true);
  assert.equal(staged.card.categories.includes(raw), true);
  // the stage audit must never interpolate caller-controlled category text
  assert.equal(JSON.stringify(h.repo.findAudits({})).includes(raw), false);

  const deleted = h.control.resolveSensitiveCard(ownerReq({
    cardId: staged.cardId,
    action: 'delete',
  }));
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.equal(deleted.card.preview, null);
  assert.deepEqual(deleted.card.categories, []);
  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(JSON.stringify(h.repo.findAudits({})).includes(raw), false);
  assert.equal(JSON.stringify(h.repo.listMeta()).includes(raw), false);

  // same scrub on TTL expiry
  const q2 = openQuestion(h.write, 'r4-raw-open-2');
  const staged2 = h.write.appraiseAndCommit({
    ...sensitiveAppraise(q2, 'r4-raw-appraise-2'),
    herWords: '今天阳光很好',
    candidate: { kind: 'semantic', gist: '今天天气不错' },
    sensitiveCategories: [raw],
  });
  assert.equal(staged2.pending, true);
  h.clock.now = new Date(Date.parse(NOW) + 25 * 60 * 60 * 1000).toISOString();
  const swept = h.write.sensitiveCards.sweepExpired();
  assert.ok(swept.expired.includes(staged2.cardId));
  assert.equal(h.control.getSensitiveCard(ownerReq({ cardId: staged2.cardId })).card.status, 'expired');
  assert.equal(JSON.stringify(h.repo.findAudits({})).includes(raw), false);
  assert.equal(JSON.stringify(h.repo.listMeta()).includes(raw), false);
});

contractTest('round4 regression: two ownerIds sharing one provider have isolated sensitive cards (list/get/resolve)', async (t) => {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  let seq = 0;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => NOW,
    newId: (prefix) => `${prefix}_r4own${++seq}`,
  });
  const serviceA = await createFakeAssociativeMemoryService({
    loaded,
    ownerId: 'r4-owner-a',
    sessions: [{ id: 'r4-desk-a', channelId: OWNER_DESK }],
  });
  const serviceB = await createFakeAssociativeMemoryService({
    loaded,
    ownerId: 'r4-owner-b',
    sessions: [{ id: 'r4-desk-b', channelId: OWNER_DESK }],
  });
  const unregisterA = serviceA.registerProvider(provider);
  const unregisterB = serviceB.registerProvider(provider);
  t.after(() => unregisterA());
  t.after(() => unregisterB());
  const handleA = serviceA.connect(PROVIDER_ID);
  const handleB = serviceB.connect(PROVIDER_ID);
  for (const [service, handle] of [[serviceA, handleA], [serviceB, handleB]]) {
    const descriptor = service.descriptorFor(PROVIDER_ID);
    const requested = descriptor.requestConnection({ enabled: true });
    if (requested.pending) assert.equal(service.confirmConnectionByOwner(requested.requestId).ok, true);
  }
  const scopeA = { sessionId: 'r4-desk-a', context: { channelId: OWNER_DESK } };
  const scopeB = { sessionId: 'r4-desk-b', context: { channelId: OWNER_DESK } };
  assert.equal(handleA.bindSession(scopeA.sessionId, { channelId: OWNER_DESK }).ok, true);
  assert.equal(handleB.bindSession(scopeB.sessionId, { channelId: OWNER_DESK }).ok, true);

  const opened = handleA.write({
    ...scopeA,
    action: 'open_question',
    request: {
      opKey: 'r4-owner-open',
      herWords: NEUTRAL_HER_WORDS,
      whyInteresting: '这一轮她自己问起',
      gap: { missing: '能记多久' },
      whyNow: '这一轮她自己问起',
    },
  });
  assert.equal(opened.ok, true);
  const staged = handleA.write({
    ...scopeA,
    action: 'appraise_and_commit',
    request: sensitiveAppraise(opened.questionId, 'r4-owner-appraise'),
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.pending, true);

  const listedByB = handleB.internal.control.listSensitiveCards(scopeB);
  assert.equal(listedByB.ok, true);
  assert.equal(listedByB.cards.some((card) => card.id === staged.cardId), false);
  const gotByB = handleB.internal.control.getSensitiveCard({ ...scopeB, cardId: staged.cardId });
  assert.equal(gotByB.ok, false);
  const resolvedByB = handleB.internal.control.resolveSensitiveCard({
    ...scopeB,
    cardId: staged.cardId,
    action: 'accept',
  });
  assert.equal(resolvedByB.ok, false);
  assert.equal(repo.findRecords({}).length, 0);

  // owner A still sees and resolves its own card
  const listedByA = handleA.internal.control.listSensitiveCards(scopeA);
  assert.ok(listedByA.cards.some((card) => card.id === staged.cardId));
  const acceptedByA = handleA.internal.control.resolveSensitiveCard({
    ...scopeA,
    cardId: staged.cardId,
    action: 'accept',
  });
  assert.equal(acceptedByA.ok, true, JSON.stringify(acceptedByA));
  assert.equal(repo.findRecords({}).length, 1);
});

contractTest('gate-blocker regression: same sessionId + same opKey across two ownerIds must not replay owner A accept or hydrate its record', async (t) => {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  let seq = 0;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => NOW,
    newId: (prefix) => `${prefix}_gb${++seq}`,
  });
  const SHARED_SESSION = 'desk-1';
  const serviceA = await createFakeAssociativeMemoryService({
    loaded,
    ownerId: 'gate-owner-a',
    sessions: [{ id: SHARED_SESSION, channelId: OWNER_DESK }],
  });
  const serviceB = await createFakeAssociativeMemoryService({
    loaded,
    ownerId: 'gate-owner-b',
    sessions: [{ id: SHARED_SESSION, channelId: OWNER_DESK }],
  });
  const unregisterA = serviceA.registerProvider(provider);
  const unregisterB = serviceB.registerProvider(provider);
  t.after(() => unregisterA());
  t.after(() => unregisterB());
  const handleA = serviceA.connect(PROVIDER_ID);
  const handleB = serviceB.connect(PROVIDER_ID);
  for (const [service, handle] of [[serviceA, handleA], [serviceB, handleB]]) {
    const descriptor = service.descriptorFor(PROVIDER_ID);
    const requested = descriptor.requestConnection({ enabled: true });
    if (requested.pending) assert.equal(service.confirmConnectionByOwner(requested.requestId).ok, true);
  }
  const scope = { sessionId: SHARED_SESSION, context: { channelId: OWNER_DESK } };
  assert.equal(handleA.bindSession(SHARED_SESSION, { channelId: OWNER_DESK }).ok, true);
  assert.equal(handleB.bindSession(SHARED_SESSION, { channelId: OWNER_DESK }).ok, true);

  const opened = handleA.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: 'gb-open',
      herWords: NEUTRAL_HER_WORDS,
      whyInteresting: '这一轮她自己问起',
      gap: { missing: '能记多久' },
      whyNow: '这一轮她自己问起',
    },
  });
  assert.equal(opened.ok, true);
  const staged = handleA.write({
    ...scope,
    action: 'appraise_and_commit',
    request: sensitiveAppraise(opened.questionId, 'gb-appraise'),
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.pending, true);

  // owner A accepts with the shared opKey; hydrated record belongs to its card.
  const accepted = handleA.internal.control.resolveSensitiveCard({
    ...scope,
    cardId: staged.cardId,
    action: 'accept',
    opKey: 'SHARED-K',
  });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.replayed, false);
  assert.ok(accepted.recordId);
  assert.equal(accepted.record.id, accepted.recordId);
  assert.equal(accepted.record.gist, SENSITIVE_GIST);
  assert.equal(accepted.record.herWords, SENSITIVE_HER_WORDS);
  assert.equal(accepted.card.ownerId, 'gate-owner-a');
  assert.equal(accepted.card.recordId, accepted.recordId);
  assert.equal(repo.findRecords({}).length, 1);

  // owner B has the same sessionId and uses owner A's cardId + the same opKey.
  // It must be rejected — no replayed accepted receipt, no record/card hydration.
  const byB = handleB.internal.control.resolveSensitiveCard({
    ...scope,
    cardId: staged.cardId,
    action: 'accept',
    opKey: 'SHARED-K',
  });
  assert.equal(byB.ok, false, JSON.stringify(byB));
  assert.equal(byB.recordId, undefined);
  assert.equal(byB.record, undefined);
  assert.equal(JSON.stringify(byB).includes(SENSITIVE_GIST), false);
  assert.equal(JSON.stringify(byB).includes(SENSITIVE_HER_WORDS), false);
  assert.equal(repo.findRecords({}).length, 1);

  const gotByB = handleB.internal.control.getSensitiveCard({ ...scope, cardId: staged.cardId });
  assert.equal(gotByB.ok, false);
  assert.equal(JSON.stringify(gotByB).includes(SENSITIVE_GIST), false);
  assert.equal(JSON.stringify(gotByB).includes(SENSITIVE_HER_WORDS), false);
  const listedByB = handleB.internal.control.listSensitiveCards(scope);
  assert.equal(listedByB.ok, true);
  assert.equal(listedByB.count, 0);
  assert.equal(listedByB.cards.some((card) => card.id === staged.cardId), false);

  // A can still hydrate its own accepted card; B's no-opKey resolve stays rejected.
  const gotByA = handleA.internal.control.getSensitiveCard({ ...scope, cardId: staged.cardId });
  assert.equal(gotByA.ok, true);
  assert.equal(gotByA.card.status, 'accepted');
  assert.ok(handleA.internal.control.listSensitiveCards(scope).cards.some((card) => card.id === staged.cardId));
  assert.equal(
    handleB.internal.control.resolveSensitiveCard({ ...scope, cardId: staged.cardId, action: 'accept' }).ok,
    false,
  );
  assert.equal(repo.findRecords({}).length, 1);
});
