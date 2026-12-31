import test from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { createWriteService } from '../src/services/write-service.mjs';
import { createRecallService } from '../src/services/recall-service.mjs';
import {
  classifySensitivity,
  collectSensitivityText,
  createSensitiveCardService,
  sensitivityForRecord,
  SENSITIVE_CARD_ACTIONS,
  SENSITIVE_CARD_AUDIT,
  SENSITIVE_CARD_CODES,
  SENSITIVE_CARD_META_PREFIX,
  SENSITIVE_CARD_STATUS,
  SENSITIVE_CATEGORIES,
  DEFAULT_SENSITIVE_CARD_TTL_MS,
} from '../src/services/sensitive-card.mjs';

const NOW = '2026-12-27T04:00:00.000Z';
const TTL_MS = 60 * 60 * 1000;
const SESSION = 'sess-sensitive-card';
const OWNER = 'owner:desk';
const REVIEW_AT = '2027-01-26T04:00:00.000Z';

const NEUTRAL_HER_WORDS = '渡鸦真的记得住人脸吗？我想知道能记多久。';
const NEUTRAL_GIST = '渡鸦能记住人脸，实验记录持续数年';
const SENSITIVE_HER_WORDS = '最近总是焦虑失眠，情绪很低落。';
const SENSITIVE_GIST = '她最近焦虑失眠，情绪低落';
const SENSITIVE_PHRASE = '焦虑失眠';

function createHarness(t, extra = {}) {
  const clock = { now: NOW };
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => clock.now });
  t.after(() => repo.close());
  let seq = 0;
  const newId = (prefix) => `${prefix}_t${++seq}`;
  const writeService = createWriteService({ store: repo, now: () => clock.now, newId });
  const cards = createSensitiveCardService({
    store: repo,
    writeService,
    now: () => clock.now,
    newId,
    cardTtlMs: TTL_MS,
    ...extra,
  });
  const recall = createRecallService({ store: repo, now: () => clock.now });
  let questionSeq = 0;
  function newQuestion(herWords = NEUTRAL_HER_WORDS) {
    questionSeq += 1;
    const out = writeService.openQuestion({
      opKey: `open-${questionSeq}`,
      channelId: OWNER,
      herWords,
      whyInteresting: '这一轮她自己问起',
      gap: { known: [], missing: '想弄明白这件事', guesses: [] },
      whyNow: '这一轮她自己问起',
    });
    assert.equal(out.ok, true, JSON.stringify(out));
    return out.question.id;
  }
  return { clock, repo, writeService, cards, recall, newQuestion };
}

function sensitiveRequest(h, opKey, overrides = {}) {
  const questionId = overrides.questionId ?? h.newQuestion();
  return {
    opKey,
    channelId: OWNER,
    questionId,
    herWords: SENSITIVE_HER_WORDS,
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: SENSITIVE_GIST },
    ...overrides,
  };
}

function stageSensitive(h, opKey, overrides = {}) {
  const request = sensitiveRequest(h, opKey, overrides);
  const staged = h.cards.stageWrite(request);
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.staged, true, JSON.stringify(staged));
  assert.equal(staged.status, SENSITIVE_CARD_STATUS.PENDING);
  assert.equal(staged.card.status, 'pending');
  return { request, staged, cardId: staged.cardId };
}

function recallOwner(recall, query) {
  return recall.recall({
    sessionId: SESSION,
    context: { channelId: OWNER },
    query,
    topK: 8,
  });
}

const auditActions = (repo) => repo.findAudits({}).map((audit) => audit.action);
const metaJson = (repo) => JSON.stringify(repo.listMeta());

// ---------------------------------------------------------------------------
// pure classifier
// ---------------------------------------------------------------------------

test('classifier: six canonical categories are detected from text (health/emotion/family/relationship/third_party/personal_info)', () => {
  assert.deepEqual([...SENSITIVE_CATEGORIES], [
    'health', 'emotion', 'family', 'relationship', 'third_party', 'personal_info',
  ]);
  const cases = [
    ['health', '我确诊了高血压，每天都要吃药。'],
    ['emotion', '最近总是失眠，情绪很低落。'],
    ['family', '我妈和我爸昨天又因为家里的事吵起来了。'],
    ['relationship', '我和男友分手了。'],
    ['third_party', '我朋友的秘密被说出去了。'],
    ['personal_info', '我的住址是某小区，手机号 13800138000。'],
  ];
  for (const [category, text] of cases) {
    const result = classifySensitivity(text);
    assert.equal(result.sensitive, true, `${category}: ${JSON.stringify(result)}`);
    assert.ok(result.categories.includes(category), `${category}: ${JSON.stringify(result.categories)}`);
    assert.equal(typeof result.reason, 'string', category);
    assert.ok(result.reason.length > 0, category);
    assert.equal(typeof result.confidence, 'number', category);
    assert.ok(result.confidence > 0 && result.confidence <= 1, category);
    assert.equal(result.source, 'keyword', category);
    assert.ok(Array.isArray(result.matches), category);
  }
  // "男朋友" contains "朋友" but is a relationship cue, not third-party gossip.
  const relationship = classifySensitivity('我和男朋友分手了。');
  assert.ok(relationship.categories.includes('relationship'));
  assert.equal(relationship.categories.includes('third_party'), false);
});

test('classifier: text always runs; sensitiveCategories (incl. []) only adds hits and cannot clear text cues; aliases + sensitivity enum are honoured', () => {
  const neutral = classifySensitivity(NEUTRAL_GIST);
  assert.equal(neutral.sensitive, false);
  assert.deepEqual(neutral.categories, []);
  assert.equal(neutral.confidence, 0);
  assert.equal(neutral.source, 'none');
  assert.equal(typeof neutral.reason, 'string');

  // explicit categories are additive: the text has health cues, the explicit
  // category adds family — neither side clears the other.
  const explicit = classifySensitivity({
    text: '我确诊了糖尿病，每天吃药。',
    sensitiveCategories: ['family'],
  });
  assert.equal(explicit.sensitive, true);
  assert.deepEqual(explicit.categories, ['health', 'family']);
  assert.equal(explicit.source, 'explicit');
  assert.equal(explicit.confidence, 1);
  assert.match(explicit.reason, /explicit/);

  // explicit can make clean text sensitive too.
  const explicitOnClean = classifySensitivity({
    text: '今天天气不错。',
    sensitiveCategories: ['health'],
  });
  assert.equal(explicitOnClean.sensitive, true);
  assert.deepEqual(explicitOnClean.categories, ['health']);

  // [] can NEVER clear a text hit: the classifier still runs and sees health.
  const explicitEmpty = classifySensitivity({
    text: '我确诊了糖尿病，每天吃药。',
    sensitiveCategories: [],
  });
  assert.equal(explicitEmpty.sensitive, true);
  assert.deepEqual(explicitEmpty.categories, ['health']);
  assert.equal(explicitEmpty.source, 'keyword');
  // A clean text + [] is still just clean ([] adds nothing).
  assert.equal(classifySensitivity({ text: '今天天气不错。', sensitiveCategories: [] }).sensitive, false);

  // aliases normalize to the six canonical names.
  const aliases = classifySensitivity({
    text: '',
    sensitiveCategories: ['mental', 'personal-info', 'third-party'],
  });
  assert.equal(aliases.sensitive, true);
  assert.deepEqual(aliases.categories, ['emotion', 'third_party', 'personal_info']);

  // schema sensitivity enum is explicit only when non-none; a bare 'none'
  // (schema default) must not mask text cues.
  const fromSensitivity = classifySensitivity({ text: '今天天气不错。', sensitivity: 'emotion' });
  assert.equal(fromSensitivity.sensitive, true);
  assert.deepEqual(fromSensitivity.categories, ['emotion']);
  assert.equal(fromSensitivity.source, 'explicit');
  const noneFallsBackToText = classifySensitivity({ text: '我确诊了糖尿病。', sensitivity: 'none' });
  assert.equal(noneFallsBackToText.sensitive, true);
  assert.deepEqual(noneFallsBackToText.categories, ['health']);
  // sensitivity is additive too: it cannot replace text-detected categories.
  const additiveSensitivity = classifySensitivity({ text: '我最近情绪很低落。', sensitivity: 'health' });
  assert.equal(additiveSensitivity.sensitive, true);
  assert.deepEqual(additiveSensitivity.categories, ['health', 'emotion']);

  // input object text is collected from herWords / candidate.gist too.
  assert.ok(collectSensitivityText({ herWords: 'a', candidate: { gist: 'b' } }).includes('b'));
  assert.equal(classifySensitivity({ candidate: { gist: '我朋友把她的秘密告诉我了' } }).sensitive, true);
});

test('classifier: canonical categories fold into the four-value am_record.sensitivity enum', () => {
  assert.equal(sensitivityForRecord([]), 'none');
  assert.equal(sensitivityForRecord(['health']), 'health');
  assert.equal(sensitivityForRecord(['emotion']), 'emotion');
  assert.equal(sensitivityForRecord(['family']), 'family');
  assert.equal(sensitivityForRecord(['relationship']), 'family');
  assert.equal(sensitivityForRecord(['third_party']), 'third_party');
  assert.equal(sensitivityForRecord(['personal_info']), 'third_party');
  assert.equal(sensitivityForRecord(['emotion', 'health']), 'health');
  assert.equal(sensitivityForRecord(['relationship', 'emotion']), 'emotion');
  assert.equal(sensitivityForRecord(['something_unknown']), 'third_party');
});

// ---------------------------------------------------------------------------
// stage / pending
// ---------------------------------------------------------------------------

test('stageWrite: a sensitive curiosity write becomes a pending card; no record, appraisal or touch is written and recall sees nothing', (t) => {
  const h = createHarness(t);
  const { staged, cardId } = stageSensitive(h, 'op-stage-1');
  const card = staged.card;

  assert.equal(card.status, 'pending');
  assert.equal(card.entry, 'curiosity');
  assert.equal(card.sensitive, true);
  assert.ok(card.categories.includes('emotion'));
  assert.equal(card.sensitivity, 'emotion');
  assert.equal(card.preview.gist, SENSITIVE_GIST);
  assert.equal(card.preview.herWords, SENSITIVE_HER_WORDS);
  assert.equal(card.preview.questionId, staged.card.preview.questionId);
  assert.equal(card.recordId, null);
  assert.equal(card.doNotMentionId, null);
  assert.equal(card.resolvedAt, null);
  // the internal draft is not part of the public card
  assert.equal(card.writeRequest, undefined);
  assert.equal(typeof card.createdAt, 'string');
  assert.equal(Date.parse(card.expiresAt) - Date.parse(NOW), TTL_MS);
  assert.equal(DEFAULT_SENSITIVE_CARD_TTL_MS, 24 * 60 * 60 * 1000);

  // Nothing long-term exists while pending: no record, no appraisal, no touch.
  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(h.repo.findAppraisals({}).length, 0);
  assert.equal(h.repo.findTouches({}).length, 0);

  // recall/read hard paths cannot see the pending card (there is no record).
  const visible = recallOwner(h.recall, '焦虑 失眠 情绪');
  assert.equal(visible.ok, true);
  assert.equal(visible.hits.length, 0);
  assert.equal(visible.files.length, 0);
  assert.equal(visible.questions.length, 0);
  assert.equal(h.recall.read({ sessionId: SESSION, context: { channelId: OWNER }, id: cardId }), null);

  // card is visible through the owner control read methods.
  assert.equal(h.cards.getCard(cardId).status, 'pending');
  assert.equal(h.cards.listPendingCards().length, 1);
  assert.equal(h.cards.listCards({ status: 'pending' }).length, 1);
  assert.equal(h.cards.listCards({ status: 'accepted' }).length, 0);
  assert.equal(h.cards.getCard(cardId, { channelId: 'group:g1' }), null);

  // stage is audited (no raw text in the note).
  const stagedAudits = h.repo.findAudits({}).filter((a) => a.action === SENSITIVE_CARD_AUDIT.STAGED);
  assert.equal(stagedAudits.length, 1);
  assert.equal(stagedAudits[0].objectId, cardId);
  assert.equal(JSON.stringify(stagedAudits).includes(SENSITIVE_HER_WORDS), false);
  assert.equal(JSON.stringify(stagedAudits).includes(SENSITIVE_GIST), false);
});

test('stageWrite: non-sensitive requests go straight through the normal write path; explicit [] cannot clear a sensitive text cue', (t) => {
  const h = createHarness(t);
  const questionId = h.newQuestion();
  const neutral = {
    opKey: 'op-neutral-1',
    channelId: OWNER,
    questionId,
    herWords: NEUTRAL_HER_WORDS,
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: NEUTRAL_GIST },
  };
  const direct = h.cards.stageWrite(neutral);
  assert.equal(direct.ok, true, JSON.stringify(direct));
  assert.equal(direct.staged, false);
  assert.equal(direct.card, null);
  assert.equal(direct.record.gist, NEUTRAL_GIST);
  assert.equal(direct.record.sensitivity, 'none');
  assert.equal(h.repo.findRecords({}).length, 1);
  assert.equal(h.cards.listCards().length, 0);

  // explicit empty sensitiveCategories cannot clear the text cues: it still
  // goes to a pending card and writes no record.
  const stillStaged = h.cards.stageWrite({
    ...sensitiveRequest(h, 'op-explicit-empty', { questionId: h.newQuestion() }),
    sensitiveCategories: [],
  });
  assert.equal(stillStaged.ok, true, JSON.stringify(stillStaged));
  assert.equal(stillStaged.staged, true);
  assert.equal(stillStaged.card.status, 'pending');
  assert.equal(h.repo.findRecords({}).length, 1);
  assert.equal(h.cards.listCards().length, 1);

  // [] adds nothing to clean text → the normal path still writes directly.
  const cleanWithEmpty = h.cards.stageWrite({
    ...neutral,
    opKey: 'op-explicit-empty-clean',
    questionId: h.newQuestion(),
    sensitiveCategories: [],
  });
  assert.equal(cleanWithEmpty.ok, true, JSON.stringify(cleanWithEmpty));
  assert.equal(cleanWithEmpty.staged, false);
  assert.equal(cleanWithEmpty.card, null);
  assert.equal(h.repo.findRecords({}).length, 2);
});

test('stageWrite: a sensitive request that would fail the normal write gate is not turned into a card', (t) => {
  const h = createHarness(t);
  const notCurious = h.cards.stageWrite(sensitiveRequest(h, 'op-not-curious', { curious: false }));
  assert.equal(notCurious.ok, false);
  assert.equal(notCurious.code, 'NOT_CURIOUS');
  assert.equal(notCurious.staged, false);
  assert.equal(notCurious.card, null);
  assert.ok(notCurious.appraisalId, 'the normal Appraisal archive still happens');
  assert.equal(h.repo.findAppraisals({}).length, 1);
  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(h.cards.listCards().length, 0);

  const noWords = h.cards.stageWrite(sensitiveRequest(h, 'op-no-words', {
    herWords: '   ',
    questionId: h.newQuestion(),
  }));
  assert.equal(noWords.ok, false);
  assert.equal(noWords.code, 'NO_HER_WORDS');
  assert.equal(noWords.card, null);
  assert.equal(h.cards.listCards().length, 0);
});

// ---------------------------------------------------------------------------
// four buttons
// ---------------------------------------------------------------------------

test('accept: re-enters the normal curiosity write gate, writes the record, then the card is terminal', (t) => {
  const h = createHarness(t);
  const { staged, cardId } = stageSensitive(h, 'op-accept-1');

  const result = h.cards.resolve({ cardId, action: 'accept', channelId: OWNER });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, SENSITIVE_CARD_STATUS.ACCEPTED);
  assert.equal(result.card.status, 'accepted');
  assert.ok(result.recordId);
  assert.equal(result.card.recordId, result.recordId);
  assert.equal(result.card.preview, null);
  assert.equal(result.card.writeRequest, undefined);

  const record = h.repo.getRecord(result.recordId);
  assert.equal(record.entry, 'curiosity');
  assert.equal(record.gist, SENSITIVE_GIST);
  assert.equal(record.herWords, SENSITIVE_HER_WORDS);
  assert.equal(record.sensitivity, 'emotion');
  assert.equal(record.state, 'provisional');
  assert.equal(record.touchCount, 0);
  assert.equal(record.lastTouchedAt, NOW);
  assert.equal(h.repo.findRecords({}).length, 1);
  assert.equal(h.repo.findAppraisals({}).length, 1);
  assert.equal(h.repo.getAppraisal(result.writeResult.appraisalId).recordId, result.recordId);
  assert.equal(h.repo.findAppraisals({})[0].recordId, result.recordId);

  // After acceptance recall can see it (the normal path).
  const recalled = recallOwner(h.recall, '焦虑 失眠 情绪');
  assert.equal(recalled.ok, true);
  assert.ok(recalled.hits.some((hit) => hit.record.id === result.recordId), JSON.stringify(recalled.hits));

  // Terminal: a second click cannot write or change anything.
  const again = h.cards.resolve({ cardId, action: 'accept', channelId: OWNER });
  assert.equal(again.ok, false);
  assert.equal(again.code, SENSITIVE_CARD_CODES.CARD_SETTLED);
  assert.equal(again.card.status, 'accepted');
  assert.equal(h.repo.findRecords({}).length, 1);
  assert.equal(h.repo.findAppraisals({}).length, 1);
  assert.equal(auditActions(h.repo).filter((a) => a === SENSITIVE_CARD_AUDIT.ACCEPTED).length, 1);

  // The final card's metadata no longer holds the draft text; the record does.
  assert.equal(JSON.stringify(h.cards.getCard(cardId)).includes(SENSITIVE_HER_WORDS), false);
  assert.equal(h.repo.findRecords({}).length, 1);
});

test('doNotMention: writes the record and maps to an active DoNotMention record filter (record is kept, never shown)', (t) => {
  const h = createHarness(t);
  const { cardId, staged } = stageSensitive(h, 'op-dnm-1');

  const result = h.cards.resolve({ cardId, action: 'doNotMention', channelId: OWNER });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, SENSITIVE_CARD_STATUS.DO_NOT_MENTION);
  assert.equal(result.card.status, 'do_not_mention');
  assert.ok(result.recordId);
  assert.ok(result.doNotMentionId);

  const record = h.repo.getRecord(result.recordId);
  assert.ok(record, 'DoNotMention is not delete');
  assert.equal(record.sensitivity, 'emotion');
  assert.equal(record.entry, 'curiosity');

  const dnm = h.repo.getDoNotMention(result.doNotMentionId);
  assert.ok(dnm);
  assert.equal(dnm.state, 'active');
  assert.equal(dnm.scope, OWNER);
  assert.deepEqual(dnm.target, { kind: 'record', ref: result.recordId });
  assert.equal(dnm.source, 'owner');
  assert.equal(dnm.expiresAt, null);
  assert.equal(h.repo.findDoNotMentions({}).length, 1);
  assert.equal(dnm.id, result.card.doNotMentionId);

  // Hard filter on recall + read; the record is still in am_record.
  const hidden = recallOwner(h.recall, '焦虑 失眠 情绪');
  assert.equal(hidden.ok, true);
  assert.equal(hidden.hits.length, 0);
  assert.equal(hidden.files.length, 0);
  assert.equal(h.recall.read({ sessionId: SESSION, context: { channelId: OWNER }, id: result.recordId }), null);
  assert.ok(h.repo.getRecord(result.recordId));

  // It IS DoNotMention, not delete: revoking the filter restores visibility.
  h.repo.updateDoNotMention(dnm.id, { state: 'revoked', revokedAt: NOW, updatedAt: NOW });
  const restored = recallOwner(h.recall, '焦虑 失眠 情绪');
  assert.ok(restored.hits.some((hit) => hit.record.id === result.recordId));

  assert.ok(auditActions(h.repo).includes(SENSITIVE_CARD_AUDIT.DO_NOT_MENTION));
  assert.ok(h.repo.findDoNotMentions({}).length === 1);
  // card metadata has no raw draft text after settling.
  assert.equal(JSON.stringify(staged.card).includes(SENSITIVE_HER_WORDS), true, 'preview only while pending');
  assert.equal(JSON.stringify(h.cards.getCard(cardId)).includes(SENSITIVE_HER_WORDS), false);
});

test('doNotRemember: no long-term record, no appraisal and no DoNotMention; all draft text is scrubbed', (t) => {
  const h = createHarness(t);
  const { cardId } = stageSensitive(h, 'op-dnr-1');

  const result = h.cards.resolve({ cardId, action: 'doNotRemember', channelId: OWNER });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, SENSITIVE_CARD_STATUS.DO_NOT_REMEMBER);
  assert.equal(result.card.status, 'do_not_remember');
  assert.equal(result.recordId, null);

  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(h.repo.findAppraisals({}).length, 0);
  assert.equal(h.repo.findTouches({}).length, 0);
  assert.equal(h.repo.findDoNotMentions({}).length, 0);
  assert.equal(h.repo.getRecord(cardId), null);

  // Draft text is gone from am_meta and from the audit notes.
  assert.equal(metaJson(h.repo).includes(SENSITIVE_HER_WORDS), false);
  assert.equal(metaJson(h.repo).includes(SENSITIVE_GIST), false);
  assert.equal(metaJson(h.repo).includes(SENSITIVE_PHRASE), false);
  assert.equal(JSON.stringify(h.repo.findAudits({})).includes(SENSITIVE_HER_WORDS), false);

  const card = h.cards.getCard(cardId);
  assert.equal(card.status, 'do_not_remember');
  assert.equal(card.preview, null);
  assert.equal(card.writeRequest, undefined);
  assert.equal(card.reason, null);

  // No later action can resurrect the pending card.
  const again = h.cards.resolve({ cardId, action: 'accept', channelId: OWNER });
  assert.equal(again.ok, false);
  assert.equal(again.code, SENSITIVE_CARD_CODES.CARD_SETTLED);
  assert.equal(h.repo.findRecords({}).length, 0);
  assert.ok(auditActions(h.repo).includes(SENSITIVE_CARD_AUDIT.DO_NOT_REMEMBER));
});

test('delete: discards the pending draft with no record and no tombstone (there was never a record); raw text is not retained', (t) => {
  const h = createHarness(t);
  const { cardId } = stageSensitive(h, 'op-delete-1');

  const result = h.cards.resolve({ cardId, action: 'delete', channelId: OWNER });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, SENSITIVE_CARD_STATUS.DELETED);
  assert.equal(result.card.status, 'deleted');
  assert.equal(result.recordId, null);

  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(h.repo.findAppraisals({}).length, 0);
  assert.equal(h.repo.findTouches({}).length, 0);
  assert.equal(h.repo.findDoNotMentions({}).length, 0);
  assert.equal(h.repo.getTombstone(cardId), null);

  assert.equal(metaJson(h.repo).includes(SENSITIVE_HER_WORDS), false);
  assert.equal(metaJson(h.repo).includes(SENSITIVE_GIST), false);
  assert.equal(metaJson(h.repo).includes(SENSITIVE_PHRASE), false);
  assert.equal(JSON.stringify(h.repo.findAudits({})).includes(SENSITIVE_HER_WORDS), false);

  const card = h.cards.getCard(cardId);
  assert.equal(card.status, 'deleted');
  assert.equal(card.preview, null);
  assert.equal(card.resolvedBy, 'owner');
  assert.equal(card.writeRequest, undefined);
  assert.ok(auditActions(h.repo).includes(SENSITIVE_CARD_AUDIT.DELETED));

  const again = h.cards.resolve({ cardId, action: 'accept', channelId: OWNER });
  assert.equal(again.ok, false);
  assert.equal(again.code, SENSITIVE_CARD_CODES.CARD_SETTLED);
  assert.equal(h.repo.findRecords({}).length, 0);
});

test('four button convenience methods work and use the same state machine; by=her maps DoNotMention.source=her', (t) => {
  const h = createHarness(t);
  const a = stageSensitive(h, 'op-btn-a');
  const accepted = h.cards.accept(a.cardId, { channelId: OWNER });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.status, 'accepted');

  const b = stageSensitive(h, 'op-btn-b');
  const mentioned = h.cards.doNotMention(b.cardId, { channelId: OWNER, by: 'her' });
  assert.equal(mentioned.ok, true);
  assert.equal(mentioned.status, 'do_not_mention');
  assert.equal(mentioned.doNotMention.source, 'her');

  const c = stageSensitive(h, 'op-btn-c');
  const remembered = h.cards.doNotRemember(c.cardId, { channelId: OWNER });
  assert.equal(remembered.ok, true);
  assert.equal(remembered.status, 'do_not_remember');

  const d = stageSensitive(h, 'op-btn-d');
  const deleted = h.cards.delete(d.cardId, { channelId: OWNER });
  assert.equal(deleted.ok, true);
  assert.equal(deleted.status, 'deleted');

  // snake_case action aliases map to the same four actions.
  const e = stageSensitive(h, 'op-btn-e');
  const viaAlias = h.cards.resolve({ cardId: e.cardId, action: 'do_not_remember', channelId: OWNER });
  assert.equal(viaAlias.ok, true);
  assert.equal(viaAlias.status, 'do_not_remember');

  const f = stageSensitive(h, 'op-btn-f');
  const viaAlias2 = h.cards.resolve({ cardId: f.cardId, action: 'do_not_mention', channelId: OWNER });
  assert.equal(viaAlias2.ok, true);
  assert.equal(viaAlias2.status, 'do_not_mention');
});

// ---------------------------------------------------------------------------
// TTL / expiry
// ---------------------------------------------------------------------------

test('TTL: pending expires at exactly now+ttl (fixed clock), blocks accept, and scrubs the draft', (t) => {
  const h = createHarness(t);
  const { cardId } = stageSensitive(h, 'op-expire-1');

  // one millisecond before expiry it is still pending and visible.
  h.clock.now = new Date(Date.parse(NOW) + TTL_MS - 1).toISOString();
  assert.equal(h.cards.getCard(cardId).status, 'pending');
  assert.equal(h.cards.listPendingCards().length, 1);

  // at the TTL boundary it is expired; accept must not write.
  h.clock.now = new Date(Date.parse(NOW) + TTL_MS).toISOString();
  const result = h.cards.resolve({ cardId, action: 'accept', channelId: OWNER });
  assert.equal(result.ok, false);
  assert.equal(result.code, SENSITIVE_CARD_CODES.CARD_EXPIRED);
  assert.equal(result.status, SENSITIVE_CARD_STATUS.EXPIRED);
  assert.equal(result.card.status, 'expired');

  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(h.repo.findAppraisals({}).length, 0);
  assert.equal(h.repo.findTouches({}).length, 0);
  assert.equal(h.cards.getCard(cardId).status, 'expired');
  assert.equal(h.cards.listPendingCards().length, 0);
  assert.equal(h.cards.listCards({ status: 'expired' }).length, 1);
  assert.equal(metaJson(h.repo).includes(SENSITIVE_HER_WORDS), false);
  assert.ok(auditActions(h.repo).includes(SENSITIVE_CARD_AUDIT.EXPIRED));

  // clicking again after expiry stays settled and writes nothing.
  const again = h.cards.resolve({ cardId, action: 'doNotMention', channelId: OWNER });
  assert.equal(again.ok, false);
  assert.equal(again.code, SENSITIVE_CARD_CODES.CARD_SETTLED);
  assert.equal(h.repo.findRecords({}).length, 0);
});

test('TTL: sweepExpired expires only due cards and leaves fresh pending cards alone', (t) => {
  const h = createHarness(t);
  const first = stageSensitive(h, 'op-sweep-1');
  h.clock.now = new Date(Date.parse(NOW) + TTL_MS + 1).toISOString();
  const second = stageSensitive(h, 'op-sweep-2');

  const sweep = h.cards.sweepExpired();
  assert.equal(sweep.ok, true);
  assert.deepEqual(sweep.expired, [first.cardId]);
  assert.equal(h.cards.getCard(first.cardId).status, 'expired');
  assert.equal(h.cards.getCard(second.cardId).status, 'pending');

  h.clock.now = new Date(Date.parse(h.clock.now) + TTL_MS).toISOString();
  const sweep2 = h.cards.sweepExpired();
  assert.equal(sweep2.ok, true);
  assert.deepEqual(sweep2.expired, [second.cardId]);
  assert.equal(h.cards.getCard(second.cardId).status, 'expired');
  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(auditActions(h.repo).filter((a) => a === SENSITIVE_CARD_AUDIT.EXPIRED).length, 2);
});

// ---------------------------------------------------------------------------
// permission / owner
// ---------------------------------------------------------------------------

test('owner permission: stage and every resolve need owner:desk (or an injected authorize); denials change nothing', (t) => {
  const h = createHarness(t);
  const questionId = h.newQuestion();
  const request = sensitiveRequest(h, 'op-owner-1', { questionId });

  const groupStage = h.cards.stageWrite({ ...request, channelId: 'group:g1' });
  assert.equal(groupStage.ok, false);
  assert.equal(groupStage.code, SENSITIVE_CARD_CODES.NOT_OWNER);
  assert.equal(h.cards.listCards().length, 0);

  const missingChannel = h.cards.stageWrite({ ...request, channelId: undefined });
  assert.equal(missingChannel.ok, false);
  assert.equal(missingChannel.code, SENSITIVE_CARD_CODES.NOT_OWNER);
  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(auditActions(h.repo).filter((a) => a === SENSITIVE_CARD_AUDIT.STAGED).length, 0);

  const { cardId } = stageSensitive(h, 'op-owner-2');
  for (const action of ['accept', 'doNotMention', 'doNotRemember', 'delete']) {
    const denied = h.cards.resolve({ cardId, action, channelId: 'group:g1' });
    assert.equal(denied.ok, false, action);
    assert.equal(denied.code, SENSITIVE_CARD_CODES.NOT_OWNER, action);
  }
  const deniedCtx = h.cards.resolve({ cardId, action: 'accept', context: { channelId: 'private:x' } });
  assert.equal(deniedCtx.code, SENSITIVE_CARD_CODES.NOT_OWNER);
  const deniedNoChannel = h.cards.resolve({ cardId, action: 'accept' });
  assert.equal(deniedNoChannel.code, SENSITIVE_CARD_CODES.NOT_OWNER);
  assert.equal(h.cards.getCard(cardId).status, 'pending');
  assert.equal(h.repo.findRecords({}).length, 0);

  // context.channelId=owner:desk is an accepted carrier too.
  const ok = h.cards.resolve({ cardId, action: 'accept', context: { channelId: OWNER } });
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 'accepted');
});

test('owner permission: an injected authorize(request) can veto or allow (Session Gate seam)', (t) => {
  let seen = null;
  const deniedHarness = createHarness(t, {
    authorize: (request) => {
      seen = request;
      return { allowed: false, reason: 'not-bound' };
    },
  });
  const denied = deniedHarness.cards.stageWrite(sensitiveRequest(deniedHarness, 'op-auth-1'));
  assert.equal(denied.ok, false);
  assert.equal(denied.code, SENSITIVE_CARD_CODES.NOT_OWNER);
  assert.ok(seen && seen.opKey === 'op-auth-1');

  const allowedHarness = createHarness(t, { authorize: () => true });
  const request = sensitiveRequest(allowedHarness, 'op-auth-2');
  // channelId is not needed when authorize approves (session id would live in request).
  const allowed = allowedHarness.cards.stageWrite({ ...request, channelId: undefined });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.staged, true);
});

// ---------------------------------------------------------------------------
// anchor entry and gate re-check
// ---------------------------------------------------------------------------

function anchorRequest(opKey, overrides = {}) {
  return {
    opKey,
    channelId: OWNER,
    entry: 'anchor',
    anchorKind: 'safety',
    gist: '主人对青霉素过敏，需要随身带药。',
    anchorSourceRef: 'owner-msg-1',
    ownerConfirmed: true,
    reviewAt: REVIEW_AT,
    ...overrides,
  };
}

test('anchor: sensitive anchor is staged and accept goes through the anchor gate (entry=anchor, no Appraisal)', (t) => {
  const h = createHarness(t);
  const staged = h.cards.stageWrite(anchorRequest('op-anchor-1'));
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.staged, true);
  assert.equal(staged.card.entry, 'anchor');
  assert.ok(staged.card.categories.includes('health'));
  assert.equal(h.repo.findRecords({}).length, 0);

  const accepted = h.cards.accept(staged.cardId, { channelId: OWNER });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.status, 'accepted');
  const record = h.repo.getRecord(accepted.recordId);
  assert.equal(record.entry, 'anchor');
  assert.equal(record.anchorKind, 'safety');
  assert.equal(record.anchorSourceRef, 'owner-msg-1');
  assert.equal(record.ownerConfirmed, true);
  assert.equal(record.reviewAt, REVIEW_AT);
  assert.equal(record.sensitivity, 'health');
  assert.equal(record.gist, '主人对青霉素过敏，需要随身带药。');
  assert.equal(h.repo.findAppraisals({}).length, 0);
  assert.equal(h.repo.findRecords({}).length, 1);

  // an anchor failing the anchor gate at stage time is delegated and no card.
  const notConfirmed = h.cards.stageWrite(anchorRequest('op-anchor-2', { ownerConfirmed: false }));
  assert.equal(notConfirmed.ok, false);
  assert.equal(notConfirmed.code, 'OWNER_CONFIRMATION_REQUIRED');
  assert.equal(notConfirmed.staged, false);
  assert.equal(notConfirmed.card, null);
  assert.equal(h.repo.findRecords({}).length, 1);
});

test('anchor: accept re-runs the anchor gate; a reviewAt that went stale rejects and the card remains pending', (t) => {
  const h = createHarness(t);
  // reviewAt is before the card TTL, so the anchor gate (not TTL) is what rejects.
  const nearReview = new Date(Date.parse(NOW) + 10 * 60 * 1000).toISOString();
  const staged = h.cards.stageWrite(anchorRequest('op-anchor-3', { reviewAt: nearReview }));
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.staged, true);

  h.clock.now = new Date(Date.parse(nearReview) + 60 * 1000).toISOString();
  const late = h.cards.accept(staged.cardId, { channelId: OWNER });
  assert.equal(late.ok, false, JSON.stringify(late));
  assert.equal(late.code, 'REVIEW_AT_NOT_FUTURE');
  assert.equal(late.status, SENSITIVE_CARD_STATUS.PENDING);
  assert.equal(h.cards.getCard(staged.cardId).status, 'pending');
  assert.equal(h.repo.findRecords({}).length, 0);
  assert.equal(h.repo.findAppraisals({}).length, 0);
});

// ---------------------------------------------------------------------------
// idempotency / dedupe / validation
// ---------------------------------------------------------------------------

test('stage dedupe: same entry+opKey+payload returns the same pending card; a different payload is STALE; re-stage after settle returns the settled card without rewriting', (t) => {
  const h = createHarness(t);
  const request = sensitiveRequest(h, 'op-dedupe-1');

  const first = h.cards.stageWrite(request);
  const replay = h.cards.stageWrite(request);
  assert.equal(first.ok, true);
  assert.equal(replay.ok, true);
  assert.equal(replay.deduped, true);
  assert.equal(replay.cardId, first.cardId);
  assert.equal(replay.staged, true);
  assert.equal(h.cards.listCards().length, 1);
  assert.equal(h.repo.findRecords({}).length, 0);

  const changed = h.cards.stageWrite({ ...request, herWords: `${SENSITIVE_HER_WORDS} 还有别的。` });
  assert.equal(changed.ok, false);
  assert.equal(changed.code, SENSITIVE_CARD_CODES.STALE);
  assert.equal(h.cards.listCards().length, 1);

  const accepted = h.cards.accept(first.cardId, { channelId: OWNER });
  assert.equal(accepted.ok, true);
  const afterSettle = h.cards.stageWrite(request);
  assert.equal(afterSettle.ok, true);
  assert.equal(afterSettle.deduped, true);
  assert.equal(afterSettle.cardId, first.cardId);
  assert.equal(afterSettle.staged, false);
  assert.equal(afterSettle.status, 'accepted');
  assert.equal(h.repo.findRecords({}).length, 1);
  assert.equal(h.repo.findAppraisals({}).length, 1);
});

test('resolve validation: unknown/empty card/action/by return structured failures and change nothing', (t) => {
  const h = createHarness(t);
  assert.equal(h.cards.stageWrite(null).code, SENSITIVE_CARD_CODES.INVALID);
  assert.equal(h.cards.stageWrite({ opKey: '', channelId: OWNER, herWords: SENSITIVE_HER_WORDS, curious: true, decision: 'commit' }).code, SENSITIVE_CARD_CODES.INVALID);

  const missing = h.cards.resolve({ cardId: 'does-not-exist', action: 'accept', channelId: OWNER });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, SENSITIVE_CARD_CODES.NOT_FOUND);
  assert.equal(h.cards.resolve({ cardId: 'does-not-exist', action: 'shrug', channelId: OWNER }).code, SENSITIVE_CARD_CODES.INVALID);

  const { cardId } = stageSensitive(h, 'op-validation-1');
  assert.equal(h.cards.resolve({ cardId, action: 'shrug', channelId: OWNER }).code, SENSITIVE_CARD_CODES.INVALID);
  assert.equal(h.cards.resolve({ cardId, action: 'accept', channelId: OWNER, by: 'stranger' }).code, SENSITIVE_CARD_CODES.INVALID);
  assert.equal(h.cards.getCard(cardId).status, 'pending');
  assert.equal(h.repo.findRecords({}).length, 0);

  // unknown entry goes through writeService's same UNKNOWN_ENTRY contract.
  const unknownEntry = h.cards.stageWrite({ ...sensitiveRequest(h, 'op-unknown-entry'), entry: 'nonsense' });
  assert.equal(unknownEntry.ok, false);
  assert.equal(unknownEntry.code, 'UNKNOWN_ENTRY');
  assert.equal(unknownEntry.card, null);
});

test('audit: every branch (accept / doNotMention / doNotRemember / delete / expired) leaves an action row, with no raw text and no raw draft left in am_meta', (t) => {
  const h = createHarness(t);
  const questionId = h.newQuestion();
  const mk = (opKey) => sensitiveRequest(h, opKey, { questionId });

  const acceptedCard = h.cards.stageWrite(mk('op-audit-accept'));
  assert.equal(h.cards.accept(acceptedCard.cardId, { channelId: OWNER }).ok, true);

  const dnmCard = h.cards.stageWrite(mk('op-audit-dnm'));
  assert.equal(h.cards.doNotMention(dnmCard.cardId, { channelId: OWNER }).ok, true);

  const dnrCard = h.cards.stageWrite(mk('op-audit-dnr'));
  assert.equal(h.cards.doNotRemember(dnrCard.cardId, { channelId: OWNER }).ok, true);

  const deletedCard = h.cards.stageWrite(mk('op-audit-delete'));
  assert.equal(h.cards.delete(deletedCard.cardId, { channelId: OWNER }).ok, true);

  const expiringCard = h.cards.stageWrite(mk('op-audit-expire'));
  h.clock.now = new Date(Date.parse(NOW) + TTL_MS).toISOString();
  const expired = h.cards.resolve({ cardId: expiringCard.cardId, action: 'accept', channelId: OWNER });
  assert.equal(expired.code, SENSITIVE_CARD_CODES.CARD_EXPIRED);

  const actions = auditActions(h.repo);
  for (const required of [
    SENSITIVE_CARD_AUDIT.STAGED,
    SENSITIVE_CARD_AUDIT.ACCEPTED,
    SENSITIVE_CARD_AUDIT.DO_NOT_MENTION,
    SENSITIVE_CARD_AUDIT.DO_NOT_REMEMBER,
    SENSITIVE_CARD_AUDIT.DELETED,
    SENSITIVE_CARD_AUDIT.EXPIRED,
  ]) {
    assert.ok(actions.includes(required), required);
  }
  assert.equal(actions.filter((a) => a === SENSITIVE_CARD_AUDIT.STAGED).length, 5);

  const auditsJson = JSON.stringify(h.repo.findAudits({}));
  assert.equal(auditsJson.includes(SENSITIVE_HER_WORDS), false);
  assert.equal(auditsJson.includes(SENSITIVE_GIST), false);
  assert.equal(metaJson(h.repo).includes(SENSITIVE_PHRASE), false);

  // pending cards: only the two that were actually accepted / doNotMention'd
  // produced records (records live in am_record, not in am_meta).
  assert.equal(h.repo.findRecords({}).length, 2);
  assert.equal(h.repo.findDoNotMentions({}).length, 1);
  assert.equal(h.cards.listPendingCards().length, 0);
  const keys = Object.keys(h.repo.listMeta()).filter((key) => key.startsWith(SENSITIVE_CARD_META_PREFIX));
  assert.equal(keys.length, 5);
});
