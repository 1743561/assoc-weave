import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { POLICY_VERSION } from '../src/core/constants.mjs';
import { computeConfidence } from '../src/services/confidence.mjs';
import {
  AUTO_INQUIRY_DAILY_LIMIT,
  INQUIRY_BUDGET,
  INQUIRY_SERVICE_AUDIT,
  INQUIRY_STEP_KIND,
  createInquiryService,
  sanitizeInquiryQuery,
  validEvidenceUrl,
} from '../src/services/inquiry-service.mjs';
import { createWriteService } from '../src/services/write-service.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';

// Fixed timestamps only; every database is a real Repository over an
// in-memory SQLite connection (same schema/migrations as production).
const T0 = '2027-05-01T09:00:00.000Z';
const T1 = '2027-05-02T09:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSION = 'desk-inquiry-1';

let seq = 0;
const nextOpKey = (label = 'op') => `${label}-${++seq}`;

function seedQuestion(repo, overrides = {}) {
  const n = ++seq;
  const state = overrides.state ?? 'open';
  const interestState = overrides.interestState
    ?? (state === 'in_check' ? 'probing' : state === 'answered' ? 'answered' : 'open');
  const interestId = `interest_inq_${n}`;
  const questionId = `question_inq_${n}`;
  const herWords = overrides.herWords ?? '渡鸦真的记得住人脸吗？我想知道能记多久。';
  const text = overrides.text ?? '渡鸦能记住人脸多久？';
  repo.insertInterest({
    id: interestId,
    herWords,
    whyInteresting: '想知道答案',
    fromEventIds: [],
    state: interestState,
    seenAt: T0,
    reopenedFrom: null,
    createdAt: T0,
    updatedAt: T0,
  });
  repo.insertQuestion({
    id: questionId,
    interestId,
    text,
    herWords,
    gap: { known: [], missing: '能记多久', guesses: [] },
    expectedInfoGain: null,
    learnability: null,
    cost: null,
    whyNow: '此刻想问',
    origin: 'conversation',
    originRef: null,
    state,
    askCount: 0,
    lastShownTurnId: null,
    nextReviewAt: null,
    createdAt: T0,
    updatedAt: T0,
  });
  return { interestId, questionId, herWords, text };
}

function makeWorld(t, options = {}) {
  const clock = { now: T0 };
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => clock.now });
  t.after(() => repo.close());
  let idSeq = 0;
  const newId = (prefix) => `${prefix}_m15_09_${++idSeq}`;
  const transportOptions = {};
  if (options.searchTransport !== undefined) transportOptions.searchTransport = options.searchTransport;
  if (options.fetchTransport !== undefined) transportOptions.fetchTransport = options.fetchTransport;
  const inquiry = createInquiryService({
    store: repo,
    now: () => clock.now,
    newId,
    ...transportOptions,
    ...(options.inquiryBudget === undefined ? {} : { budget: options.inquiryBudget }),
    ...(options.dailyAutoLimit === undefined ? {} : { dailyAutoLimit: options.dailyAutoLimit }),
  });
  const writeService = createWriteService({
    store: repo,
    now: () => clock.now,
    newId,
    ...transportOptions,
    ...(options.allowActive === true ? { allowActive: true } : {}),
  });
  return { db, repo, inquiry, writeService, clock };
}

function beginReq(questionId, overrides = {}) {
  return { opKey: nextOpKey('begin'), questionId, trigger: 'manual', ...overrides };
}

function searchReq(inquiryId, query = 'raven face recognition duration', overrides = {}) {
  return { opKey: nextOpKey('search'), inquiryId, query, ...overrides };
}

function fetchReq(inquiryId, url = 'https://example.test/raven', overrides = {}) {
  return { opKey: nextOpKey('fetch'), inquiryId, url, ...overrides };
}

function evidenceReq(inquiryId, questionId, overrides = {}) {
  return {
    opKey: nextOpKey('evidence'),
    inquiryId,
    questionId,
    kind: 'web',
    url: 'https://example.test/raven-face-study',
    title: 'Raven study',
    quote: 'Ravens remember human faces.',
    accessedAt: T0,
    credibility: 0.7,
    ...overrides,
  };
}

function beginQuestion(w, overrides = {}) {
  const q = seedQuestion(w.repo, overrides);
  const started = w.inquiry.beginInquiry(beginReq(q.questionId, {
    trigger: overrides.trigger ?? 'manual',
  }));
  assert.equal(started.ok, true, JSON.stringify(started));
  return { ...q, inquiryId: started.inquiryId, started };
}

// ---------------------------------------------------------------------------
// query sanitizer / URL validator
// ---------------------------------------------------------------------------

test('sanitizeInquiryQuery: public topic query passes; her words, ids, paths, secrets, contact data are blocked', () => {
  assert.deepEqual(
    sanitizeInquiryQuery('  raven   face recognition duration '),
    { ok: true, query: 'raven face recognition duration' },
  );
  const context = {
    herWords: '渡鸦真的记得住人脸吗？我想知道能记多久。',
    text: '渡鸦能记住人脸多久？',
    sessionId: 'sess-secret-77',
    forbidden: ['Project Aurora'],
  };
  const blocked = [
    [context.herWords, 'includes_her_words'],
    ['please check sess-secret-77 now', 'includes_context_identifier'],
    ['read C:\\Users\\owner\\notes.md', 'includes_path'],
    ['alice@example.com', 'includes_email'],
    ['what is my password', 'includes_credential'],
    ['13800138000', 'includes_phone_number'],
    ['Project Aurora report', 'includes_private_term'],
    ['visit https://example.test/x', 'includes_url'],
    ['我想知道这个', 'includes_first_person'],
    ['a'.repeat(241), 'query_too_long'],
  ];
  for (const [raw, reason] of blocked) {
    const result = sanitizeInquiryQuery(raw, context);
    assert.equal(result.ok, false, `expected block: ${raw}`);
    assert.equal(result.reason, reason, raw);
  }
  assert.equal(sanitizeInquiryQuery('', context).ok, false);
  assert.equal(sanitizeInquiryQuery('ok\nnext', context).reason, 'control_characters');

  assert.equal(validEvidenceUrl('http://example.test/a'), 'http://example.test/a');
  assert.equal(validEvidenceUrl('https://example.test/a?b=1'), 'https://example.test/a?b=1');
  for (const bad of [
    'ftp://example.test/a',
    'javascript:alert(1)',
    'file:///C:/a',
    '/relative',
    'https://u:p@example.test/a',
    'not a url',
    '',
  ]) {
    assert.equal(validEvidenceUrl(bad), null, String(bad));
  }
});

// ---------------------------------------------------------------------------
// begin_inquiry state machine / validation / daily quota
// ---------------------------------------------------------------------------

test('begin_inquiry: only open/parked; moves question to in_check, interest to probing; others STALE', (t) => {
  const w = makeWorld(t);
  const open = seedQuestion(w.repo, { state: 'open' });
  const parked = seedQuestion(w.repo, { state: 'parked' });
  const inCheck = seedQuestion(w.repo, { state: 'in_check' });
  const answered = seedQuestion(w.repo, { state: 'answered' });
  const retired = seedQuestion(w.repo, { state: 'retired' });

  const started = w.inquiry.beginInquiry(beginReq(open.questionId));
  assert.equal(started.ok, true);
  assert.equal(started.replayed, false);
  assert.equal(started.inquiry.state, 'created');
  assert.equal(started.inquiry.trigger, 'manual');
  assert.deepEqual(started.inquiry.budget, { search: 2, fetch: 3 });
  assert.deepEqual(started.inquiry.used, { search: 0, fetch: 0 });
  assert.deepEqual(started.inquiry.steps, []);
  assert.deepEqual(started.budget, { search: 2, fetch: 3 });
  assert.equal(w.repo.getQuestion(open.questionId).state, 'in_check');
  assert.equal(w.repo.getInterest(open.interestId).state, 'probing');

  const fromParked = w.inquiry.beginInquiry(beginReq(parked.questionId));
  assert.equal(fromParked.ok, true);
  assert.equal(w.repo.getQuestion(parked.questionId).state, 'in_check');
  assert.equal(w.repo.getInterest(parked.interestId).state, 'probing');

  for (const question of [inCheck, answered, retired]) {
    const rejected = w.inquiry.beginInquiry(beginReq(question.questionId));
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'STALE');
  }
  // A duplicate begin for the now in_check question is a state conflict, not
  // another inquiry (and it does not consume the daily quota).
  const duplicate = w.inquiry.beginInquiry(beginReq(open.questionId));
  assert.equal(duplicate.code, 'STALE');
  assert.equal(w.repo.findInquiries({}).length, 2);

  assert.equal(
    w.repo.findAudits({ action: INQUIRY_SERVICE_AUDIT.STARTED }).length,
    2,
  );
  assert.equal(
    w.repo.findAudits({ action: INQUIRY_SERVICE_AUDIT.QUESTION_STATE_CHANGED })
      .filter((row) => row.objectId === open.questionId).length,
    1,
  );
  assert.equal(w.repo.findAudits({ action: 'interest_state_changed' }).length, 2);
});

test('begin_inquiry: field/policy/channel checks, unknown question, and global pause write nothing', (t) => {
  const w = makeWorld(t);
  const q = seedQuestion(w.repo);
  const before = structuredClone(w.repo.getQuestion(q.questionId));

  assert.equal(w.inquiry.beginInquiry({ questionId: q.questionId, trigger: 'manual' }).code, 'INVALID');
  assert.equal(w.inquiry.beginInquiry(beginReq(q.questionId, { trigger: 'nope' })).code, 'INVALID');
  assert.equal(
    w.inquiry.beginInquiry(beginReq(q.questionId, { policyVersion: 'another-policy' })).code,
    'STALE',
  );
  assert.equal(
    w.inquiry.beginInquiry(beginReq(q.questionId, { channelId: 'channel:group:x' })).code,
    'NOT_OWNER',
  );
  assert.equal(w.inquiry.beginInquiry(beginReq('question_missing')).code, 'STALE');
  assert.deepEqual(w.repo.getQuestion(q.questionId), before);
  assert.equal(w.repo.findInquiries({}).length, 0);

  w.repo.setMeta('control.global_paused', '1');
  assert.equal(w.inquiry.beginInquiry(beginReq(q.questionId)).code, 'NOT_OWNER');
  assert.equal(w.repo.getQuestion(q.questionId).state, 'open');
  assert.equal(w.repo.findInquiries({}).length, 0);
  w.repo.setMeta('control.global_paused', '0');

  const ok = w.inquiry.beginInquiry(beginReq(q.questionId, { policyVersion: POLICY_VERSION }));
  assert.equal(ok.ok, true);
  assert.equal(ok.policyVersion, POLICY_VERSION);
});

test('budget: 2 search + 3 fetch per inquiry; calls are counted, BUDGET when exhausted, no auto Evidence', (t) => {
  const calls = [];
  const transport = (args) => {
    calls.push(structuredClone(args));
    return args.kind === 'web_search'
      ? { ok: true, items: [{ url: 'https://example.test/a', quote: 'A quoted snippet.' }] }
      : { ok: true, text: 'page text' };
  };
  const w = makeWorld(t, { searchTransport: transport, fetchTransport: transport });
  const { questionId, inquiryId } = beginQuestion(w);

  for (let i = 1; i <= 2; i += 1) {
    const out = w.inquiry.search(searchReq(inquiryId, `raven memory ${i}`));
    assert.equal(out.ok, true);
    assert.equal(out.step.ok, true);
    assert.equal(out.step.seq, i);
    assert.equal(out.step.kind, INQUIRY_STEP_KIND.search);
    assert.equal(out.step.query, `raven memory ${i}`);
    assert.equal(out.used.search, i);
    assert.equal(out.budget.search, 2 - i);
    assert.equal(out.budget.fetch, 3);
    assert.equal(out.result.ok, true);
  }
  const beforeBudget = w.inquiry.search(searchReq(inquiryId, 'raven memory 3'));
  assert.equal(beforeBudget.ok, false);
  assert.equal(beforeBudget.code, 'BUDGET');
  assert.equal(beforeBudget.used.search, 2);
  assert.equal(beforeBudget.budget.search, 0);
  assert.equal(calls.length, 2);

  for (let i = 1; i <= 3; i += 1) {
    const out = w.inquiry.fetch(fetchReq(inquiryId, `https://example.test/page-${i}`));
    assert.equal(out.ok, true);
    assert.equal(out.step.kind, INQUIRY_STEP_KIND.fetch);
    assert.equal(out.step.query, `https://example.test/page-${i}`);
    assert.equal(out.used.fetch, i);
  }
  const afterFetch = w.inquiry.fetch(fetchReq(inquiryId, 'https://example.test/page-4'));
  assert.equal(afterFetch.code, 'BUDGET');
  assert.equal(calls.length, 5);
  assert.equal(w.repo.findEvidence({}).length, 0, 'search snippets are never auto-Evidence');
  const inquiry = w.repo.getInquiry(inquiryId);
  assert.equal(inquiry.used.search, 2);
  assert.equal(inquiry.used.fetch, 3);
  assert.equal(inquiry.steps.length, 5);
  assert.deepEqual(inquiry.steps.map((step) => step.seq), [1, 2, 3, 4, 5]);
  assert.equal(inquiry.state, 'looking');
  assert.equal(w.repo.getQuestion(questionId).state, 'in_check');

  // The transport only sees the sanitized query / URL, never the question text.
  assert.deepEqual(Object.keys(calls[0]).sort(), ['kind', 'query']);
  assert.equal(JSON.stringify(calls).includes('渡鸦'), false);
  assert.equal(JSON.stringify(calls).includes('session'), false);
  assert.ok(w.repo.findAudits({ action: INQUIRY_SERVICE_AUDIT.STEP_RECORDED }).length >= 5);
});

test('re-entrant search: reservation before transport caps calls at 2 and keeps both steps', (t) => {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => T0 });
  t.after(() => repo.close());
  const calls = [];
  let service;
  let inquiryId;
  let nested;
  service = createInquiryService({
    store: repo,
    now: () => T0,
    newId: (prefix) => `${prefix}_reentrant_${++seq}`,
    searchTransport: (request) => {
      calls.push(request.query);
      if (calls.length === 1) {
        nested = service.search({
          opKey: nextOpKey('re-inner'),
          inquiryId,
          query: 'raven face recognition inner public query',
        });
      }
      return { ok: true, items: [] };
    },
  });
  const q = seedQuestion(repo);
  const started = service.beginInquiry(beginReq(q.questionId));
  inquiryId = started.inquiryId;
  const outer = service.search({
    opKey: nextOpKey('re-outer'),
    inquiryId,
    query: 'raven face recognition outer public query',
  });
  const third = service.search({
    opKey: nextOpKey('re-third'),
    inquiryId,
    query: 'raven face recognition third public query',
  });
  assert.equal(calls.length, 2);
  assert.equal(outer.ok, true);
  assert.equal(nested.ok, true);
  assert.equal(third.ok, false);
  assert.equal(third.code, 'BUDGET');
  const after = repo.getInquiry(inquiryId);
  assert.equal(after.used.search, 2);
  assert.equal(after.steps.length, 2);
  assert.deepEqual(after.steps.map((s) => s.seq), [1, 2]);
  assert.deepEqual(after.steps.map((s) => s.ok), [true, true]);
  assert.equal(after.steps[0].query, 'raven face recognition outer public query');
  assert.equal(after.steps[1].query, 'raven face recognition inner public query');
});

test('transport failure still charges and records ok=false; privacy-blocked query never reaches transport or charges', (t) => {
  let attempts = 0;
  const transport = () => {
    attempts += 1;
    if (attempts === 1) throw new Error('mock network failure');
    return { ok: true, items: [] };
  };
  const w = makeWorld(t, { searchTransport: transport, fetchTransport: transport });
  const { inquiryId } = beginQuestion(w);

  const failed = w.inquiry.search(searchReq(inquiryId, 'raven memory failure'));
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'UNAVAILABLE');
  assert.equal(failed.used.search, 1);
  assert.equal(failed.budget.search, 1);
  let inquiry = w.repo.getInquiry(inquiryId);
  assert.equal(inquiry.used.search, 1);
  assert.equal(inquiry.steps[0].ok, false);
  assert.equal(typeof inquiry.steps[0].error, 'string');
  assert.ok(inquiry.steps[0].error.length > 0);
  assert.equal(inquiry.steps[0].query, 'raven memory failure');

  const success = w.inquiry.search(searchReq(inquiryId, 'raven memory success'));
  assert.equal(success.ok, true);
  assert.equal(success.used.search, 2);
  const exhausted = w.inquiry.search(searchReq(inquiryId, 'raven memory third'));
  assert.equal(exhausted.code, 'BUDGET');
  assert.equal(attempts, 2);

  // A privacy-blocked query leaves a step/reason but is not sent and does not
  // consume a paid call.
  const q2 = seedQuestion(w.repo);
  const started = w.inquiry.beginInquiry(beginReq(q2.questionId));
  assert.equal(started.ok, true);
  const blocked = w.inquiry.search({
    opKey: nextOpKey('blocked'),
    inquiryId: started.inquiryId,
    query: q2.herWords,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'INVALID');
  assert.equal(blocked.reason, 'includes_her_words');
  assert.equal(attempts, 2);
  inquiry = w.repo.getInquiry(started.inquiryId);
  assert.equal(inquiry.used.search, 0);
  assert.equal(inquiry.steps.length, 1);
  assert.equal(inquiry.steps[0].ok, false);
  assert.equal(inquiry.steps[0].query, null);
  assert.equal(inquiry.steps[0].error, 'query_blocked:includes_her_words');

  const next = w.inquiry.search(searchReq(started.inquiryId, 'raven public topic'));
  assert.equal(next.ok, true, 'a blocked attempt did not consume budget');
  assert.equal(next.used.search, 1);
});

test('daily auto inquiry: UTC day <= 1 for non-manual triggers; manual exempt; failed auto still holds its slot; next day resets', (t) => {
  const w = makeWorld(t, {
    searchTransport: () => { throw new Error('mock offline'); },
    fetchTransport: () => { throw new Error('mock offline'); },
  });
  assert.equal(AUTO_INQUIRY_DAILY_LIMIT, 1);
  const q1 = seedQuestion(w.repo);
  const q2 = seedQuestion(w.repo);
  const q3 = seedQuestion(w.repo);
  const q4 = seedQuestion(w.repo);
  const q5 = seedQuestion(w.repo);

  assert.equal(w.inquiry.beginInquiry(beginReq(q1.questionId, { trigger: 'manual' })).ok, true);
  assert.equal(w.inquiry.beginInquiry(beginReq(q2.questionId, { trigger: 'manual' })).ok, true);
  const auto = w.inquiry.beginInquiry(beginReq(q3.questionId, { trigger: 'interest-gate' }));
  assert.equal(auto.ok, true);
  const failedSearch = w.inquiry.search(searchReq(auto.inquiryId, 'raven memory'));
  assert.equal(failedSearch.ok, false);
  assert.equal(w.repo.getInquiry(auto.inquiryId).used.search, 1);

  const secondAuto = w.inquiry.beginInquiry(beginReq(q4.questionId, { trigger: 'revisit' }));
  assert.equal(secondAuto.ok, false);
  assert.equal(secondAuto.code, 'BUDGET');
  assert.equal(w.repo.getQuestion(q4.questionId).state, 'open');
  assert.equal(w.repo.findInquiries({}).length, 3);

  const manualAfterAuto = w.inquiry.beginInquiry(beginReq(q4.questionId, { trigger: 'manual' }));
  assert.equal(manualAfterAuto.ok, true);

  w.clock.now = T1;
  const nextDay = w.inquiry.beginInquiry(beginReq(q5.questionId, { trigger: 'interest-gate' }));
  assert.equal(nextDay.ok, true);
});

// ---------------------------------------------------------------------------
// opKey / Evidence / snapshot verification
// ---------------------------------------------------------------------------

test('opKey replay: begin/search/record_evidence never double-charge or duplicate; changed payload is STALE', (t) => {
  const calls = [];
  const transport = (args) => {
    calls.push(args);
    return { ok: true, items: [] };
  };
  const w = makeWorld(t, { searchTransport: transport, fetchTransport: transport });
  const q = seedQuestion(w.repo);
  const begin = beginReq(q.questionId);
  const first = w.inquiry.beginInquiry(begin);
  assert.equal(first.ok, true);
  const replay = w.inquiry.beginInquiry({ ...begin });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.inquiryId, first.inquiryId);
  assert.equal(w.repo.findInquiries({}).length, 1);
  assert.equal(w.inquiry.beginInquiry({ ...begin, trigger: 'revisit' }).code, 'STALE');

  const search = searchReq(first.inquiryId, 'raven memory replay');
  const searched = w.inquiry.search(search);
  assert.equal(searched.ok, true);
  assert.equal(searched.used.search, 1);
  assert.equal(calls.length, 1);
  const searchedAgain = w.inquiry.search({ ...search });
  assert.equal(searchedAgain.ok, true);
  assert.equal(searchedAgain.replayed, true);
  assert.equal(searchedAgain.used.search, 1);
  assert.equal(calls.length, 1);
  assert.equal(w.inquiry.search({ ...search, query: 'another query' }).code, 'STALE');
  assert.equal(w.repo.getInquiry(first.inquiryId).used.search, 1);

  const evidence = evidenceReq(first.inquiryId, q.questionId);
  const recorded = w.inquiry.recordEvidence(evidence);
  assert.equal(recorded.ok, true);
  assert.equal(recorded.accepted, true);
  const recordedAgain = w.inquiry.recordEvidence({ ...evidence });
  assert.equal(recordedAgain.ok, true);
  assert.equal(recordedAgain.replayed, true);
  assert.equal(recordedAgain.evidenceId, recorded.evidenceId);
  assert.equal(w.repo.findEvidence({}).length, 1);
  assert.equal(w.inquiry.recordEvidence({ ...evidence, quote: 'A different quote.' }).code, 'STALE');
  assert.equal(w.repo.findEvidence({}).length, 1);
});

test('record_evidence: url/quote/accessedAt/kind/credibility validation; valid evidence fields are preserved', (t) => {
  const w = makeWorld(t);
  const { inquiryId, questionId } = beginQuestion(w);
  const invalid = [
    { url: undefined },
    { url: 'ftp://example.test/a' },
    { url: 'javascript:alert(1)' },
    { url: 'https://u:p@example.test/a' },
    { url: 'not-a-url' },
    { quote: '' },
    { quote: '   ' },
    { accessedAt: undefined },
    { accessedAt: 'not-a-time' },
    { accessedAt: '2027-13-40T00:00:00Z' },
    { kind: 'bogus' },
    { credibility: 1.2 },
    { credibility: -0.1 },
    { title: 5 },
    { sourceRef: 9 },
    { verification: 'trusted' },
  ];
  for (const overrides of invalid) {
    const out = w.inquiry.recordEvidence(evidenceReq(inquiryId, questionId, overrides));
    assert.equal(out.ok, false, JSON.stringify(overrides));
    assert.equal(out.code, 'INVALID', JSON.stringify(overrides));
  }
  assert.equal(w.repo.findEvidence({}).length, 0);

  const quoted = '  她说过：渡鸦会记住人脸。  ';
  const valid = w.inquiry.recordEvidence({
    opKey: nextOpKey('evidence-valid'),
    inquiryId,
    questionId,
    kind: 'said',
    quote: quoted,
    accessedAt: '2027-05-01T17:00:00+08:00',
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.accepted, true);
  const evidence = valid.evidence;
  assert.equal(evidence.kind, 'said');
  assert.equal(evidence.url, null);
  assert.equal(evidence.title, null);
  assert.equal(evidence.quote, quoted, 'quote is stored verbatim (not trimmed/rewritten)');
  assert.equal(evidence.accessedAt, T0, 'valid offset time is normalized to UTC ISO');
  assert.equal(evidence.verification, 'attested_by_her');
  assert.equal(evidence.snapshotHash, null);
  assert.equal(evidence.snapshotRef, null);
  assert.equal(evidence.credibility, 0.5);
  assert.equal(evidence.state, 'active');
  assert.equal(evidence.createdAt, T0);

  const web = w.inquiry.recordEvidence(evidenceReq(inquiryId, questionId, {
    url: 'http://example.test/raven',
    quote: 'Ravens remember human faces.',
    accessedAt: T0,
    credibility: 0.8,
    title: 'Raven study',
  }));
  assert.equal(web.ok, true);
  assert.equal(web.evidence.url, 'http://example.test/raven');
  assert.equal(web.evidence.credibility, 0.8);
  assert.equal(web.evidence.title, 'Raven study');

  const superseding = w.inquiry.recordEvidence(evidenceReq(inquiryId, questionId, {
    quote: 'A newer quote.',
    supersedes: evidence.id,
  }));
  assert.equal(superseding.ok, true);
  assert.equal(superseding.evidence.supersedes, evidence.id);
  assert.equal(w.repo.getEvidence(evidence.id).state, 'active', 'supersedes does not rewrite the old row');
  const badSupersedes = w.inquiry.recordEvidence(evidenceReq(inquiryId, questionId, {
    supersedes: 'evidence_missing',
  }));
  assert.equal(badSupersedes.code, 'INVALID');
  assert.equal(w.repo.findEvidence({}).length, 3);
});

test('snapshot_verified is server-decided: self-reported hash/ref without a fetch receipt stays attested', (t) => {
  const snapshotByUrl = {
    'https://example.test/verified-1': { hash: 'sha256:verified-1', ref: 'snapshot:verified-1' },
    'https://example.test/verified-2': { hash: 'sha256:verified-2', ref: 'snapshot:verified-2' },
  };
  const fetchTransport = (args) => {
    const snapshot = snapshotByUrl[args.url];
    return snapshot ? { ok: true, snapshot } : { ok: true };
  };
  const w = makeWorld(t, { fetchTransport, inquiryBudget: { search: 2, fetch: 10 } });
  const { inquiryId, questionId } = beginQuestion(w);

  const forged = [
    { verification: 'snapshot_verified' },
    { verification: 'snapshot_verified', snapshotHash: 'sha256:abc' },
    { verification: 'snapshot_verified', snapshotRef: 'snap:raven' },
    { verification: 'snapshot_verified', snapshotHash: '  ', snapshotRef: 'snap:raven' },
    { verification: 'snapshot_verified', kind: 'said', snapshotHash: 'h', snapshotRef: 'r' },
  ];
  for (const overrides of forged) {
    const out = w.inquiry.recordEvidence(evidenceReq(inquiryId, questionId, overrides));
    assert.equal(out.ok, true, JSON.stringify(overrides));
    assert.equal(out.evidence.verification, 'attested_by_her', JSON.stringify(overrides));
    assert.equal(out.evidence.snapshotHash, null);
    assert.equal(out.evidence.snapshotRef, null);
  }
  const attestedWithHashes = w.inquiry.recordEvidence(evidenceReq(inquiryId, questionId, {
    url: 'https://example.test/attested-1',
    quote: 'Attested quote one.',
    verification: 'attested_by_her',
    snapshotHash: 'sha256:attested-1',
    snapshotRef: 'snapshot:attested-1',
  }));
  assert.equal(attestedWithHashes.evidence.verification, 'attested_by_her');
  assert.equal(attestedWithHashes.evidence.snapshotHash, null);

  // Only a successful provider-owned fetch's recorded snapshot receipt (hash/
  // ref + server-issued proof) can make Evidence snapshot_verified.
  const fetched1 = w.inquiry.fetch(fetchReq(inquiryId, 'https://example.test/verified-1'));
  const fetched2 = w.inquiry.fetch(fetchReq(inquiryId, 'https://example.test/verified-2'));
  assert.equal(fetched1.ok, true);
  assert.equal(fetched2.ok, true);
  assert.ok(fetched1.step.snapshotProof);
  assert.equal(fetched1.step.snapshotHash, 'sha256:verified-1');
  assert.equal(fetched1.step.snapshotRef, 'snapshot:verified-1');
  const verified1 = w.inquiry.recordEvidence(evidenceReq(inquiryId, questionId, {
    url: 'https://example.test/verified-1',
    quote: 'Verified quote one.',
    verification: 'snapshot_verified',
    snapshotProof: fetched1.step.snapshotProof,
  }));
  const verified2 = w.inquiry.recordEvidence(evidenceReq(inquiryId, questionId, {
    url: 'https://example.test/verified-2',
    quote: 'Verified quote two.',
    verification: 'snapshot_verified',
    snapshotHash: fetched2.step.snapshotHash,
    snapshotRef: fetched2.step.snapshotRef,
  }));
  assert.equal(verified1.ok, true);
  assert.equal(verified1.evidence.verification, 'snapshot_verified');
  assert.equal(verified1.evidence.snapshotHash, 'sha256:verified-1');
  assert.equal(verified1.evidence.snapshotRef, 'snapshot:verified-1');
  assert.equal(verified2.ok, true);
  assert.equal(verified2.evidence.verification, 'snapshot_verified');

  // A made-up receipt on a URL never fetched, and another URL's real receipt,
  // still cannot verify.
  const fake = w.inquiry.recordEvidence(evidenceReq(inquiryId, questionId, {
    url: 'https://example.test/not-fetched',
    quote: 'Forged quote.',
    verification: 'snapshot_verified',
    snapshotHash: 'made-up-hash',
    snapshotRef: 'made-up-ref',
  }));
  assert.equal(fake.evidence.verification, 'attested_by_her');
  const wrongUrl = w.inquiry.recordEvidence(evidenceReq(inquiryId, questionId, {
    url: 'https://example.test/different-url',
    quote: 'Moved quote.',
    verification: 'snapshot_verified',
    snapshotHash: fetched1.step.snapshotHash,
    snapshotRef: fetched1.step.snapshotRef,
  }));
  assert.equal(wrongUrl.evidence.verification, 'attested_by_her');

  const all = w.repo.listEvidenceForQuestion(questionId);
  const strong = all.filter((item) => item.verification === 'snapshot_verified');
  const weak = all.filter((item) => item.verification === 'attested_by_her');
  assert.equal(strong.length, 2);
  assert.ok(weak.length >= 6);
  const weakResult = computeConfidence(weak, { entry: 'curiosity', now: T0, allowActive: true });
  assert.equal(weakResult.activeEligible, false);
  assert.ok(weakResult.reasons.includes('active_requires_snapshot_verified'));
  const strongResult = computeConfidence(strong, { entry: 'curiosity', now: T0, allowActive: true });
  assert.equal(strongResult.activeEligible, true);
});

test('write-service integration: two attested evidence stay provisional even with allowActive; two snapshot_verified reach active', (t) => {
  const snapshotByUrl = {
    'https://example.test/verified-study-1': { hash: 'sha256:verified-study-1', ref: 'snapshot:verified-study-1' },
    'https://example.test/verified-study-2': { hash: 'sha256:verified-study-2', ref: 'snapshot:verified-study-2' },
  };
  const fetchTransport = (args) => ({ ok: true, snapshot: snapshotByUrl[args.url] });
  const w = makeWorld(t, { allowActive: true, fetchTransport });
  const q1 = seedQuestion(w.repo);
  const b1 = w.writeService.beginInquiry(beginReq(q1.questionId));
  assert.equal(b1.ok, true, JSON.stringify(b1));
  for (let i = 1; i <= 2; i += 1) {
    const out = w.writeService.recordEvidence(evidenceReq(b1.inquiryId, q1.questionId, {
      url: `https://example.test/attested-study-${i}`,
      quote: `Attested finding number ${i}.`,
    }));
    assert.equal(out.ok, true, JSON.stringify(out));
  }
  const appraisedWeak = w.writeService.appraiseAndCommit({
    opKey: nextOpKey('appraise-weak'),
    questionId: q1.questionId,
    inquiryId: b1.inquiryId,
    herWords: '我想把这两条读到的内容记成一条。',
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: '渡鸦能记住人脸（仅口述证据）' },
  });
  assert.equal(appraisedWeak.ok, true, JSON.stringify(appraisedWeak));
  assert.equal(appraisedWeak.record.state, 'provisional');

  const q2 = seedQuestion(w.repo);
  const b2 = w.writeService.beginInquiry(beginReq(q2.questionId));
  assert.equal(b2.ok, true);
  for (let i = 1; i <= 2; i += 1) {
    const url = `https://example.test/verified-study-${i}`;
    const fetched = w.writeService.curiosityFetch(fetchReq(b2.inquiryId, url));
    assert.equal(fetched.ok, true, JSON.stringify(fetched));
    const out = w.writeService.recordEvidence(evidenceReq(b2.inquiryId, q2.questionId, {
      url,
      quote: `Verified finding number ${i}.`,
      verification: 'snapshot_verified',
      snapshotProof: fetched.step.snapshotProof,
    }));
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.evidence.verification, 'snapshot_verified');
  }
  const appraisedStrong = w.writeService.appraiseAndCommit({
    opKey: nextOpKey('appraise-strong'),
    questionId: q2.questionId,
    inquiryId: b2.inquiryId,
    herWords: '这两条是真正抓到快照的网页原文。',
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: '渡鸦能记住人脸（两条快照核实）' },
  });
  assert.equal(appraisedStrong.ok, true, JSON.stringify(appraisedStrong));
  assert.equal(appraisedStrong.record.state, 'active');
  assert.equal(appraisedStrong.record.evidenceIds.length, 2);
});

test('record_evidence / search state guards: mismatched questionId, not in_check, terminal inquiry are STALE', (t) => {
  let calls = 0;
  const transport = () => { calls += 1; return { ok: true, items: [] }; };
  const w = makeWorld(t, { searchTransport: transport, fetchTransport: transport });
  const q = seedQuestion(w.repo);
  const other = seedQuestion(w.repo);
  const started = w.inquiry.beginInquiry(beginReq(q.questionId));
  assert.equal(started.ok, true);

  assert.equal(
    w.inquiry.recordEvidence(evidenceReq(started.inquiryId, other.questionId)).code,
    'STALE',
  );
  assert.equal(
    w.inquiry.recordEvidence(evidenceReq('inquiry_missing', q.questionId)).code,
    'STALE',
  );
  assert.equal(
    w.inquiry.recordEvidence(evidenceReq(started.inquiryId, q.questionId, { inquiryId: undefined })).code,
    'INVALID',
  );

  w.repo.updateQuestion(q.questionId, { state: 'answered', updatedAt: T0 });
  assert.equal(w.inquiry.recordEvidence(evidenceReq(started.inquiryId, q.questionId)).code, 'STALE');
  const blockedSearch = w.inquiry.search(searchReq(started.inquiryId, 'raven memory'));
  assert.equal(blockedSearch.code, 'STALE');
  assert.equal(calls, 0);

  w.repo.updateQuestion(q.questionId, { state: 'in_check', updatedAt: T0 });
  w.repo.updateInquiry(started.inquiryId, { state: 'done', updatedAt: T0 });
  assert.equal(w.inquiry.recordEvidence(evidenceReq(started.inquiryId, q.questionId)).code, 'STALE');
  assert.equal(w.inquiry.search(searchReq(started.inquiryId, 'raven memory')).code, 'STALE');
  assert.equal(w.repo.findEvidence({}).length, 0);
  assert.equal(calls, 0);
});

// ---------------------------------------------------------------------------
// provider handle wiring
// ---------------------------------------------------------------------------

function makeDescriptor() {
  const flags = { enabled: true, paused: false };
  const ledger = [{ id: SESSION, context: { channelId: OWNER_DESK } }];
  const descriptor = {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:inquiry-wiring',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'inquiry-wired-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => flags.enabled,
    isPaused: () => flags.paused,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => id === SESSION,
    sessions: () => ledger,
    requestConnection: () => ({ ok: true, pending: true, requestId: 'r-inquiry' }),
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
  return { descriptor, flags };
}

test('provider handle: gated begin_inquiry/record_evidence/curiosity_search reach BUDGET; manifest is unchanged', (t) => {
  const calls = [];
  const transport = (args) => {
    calls.push(structuredClone(args));
    return args.kind === 'web_search'
      ? { ok: true, items: [{ url: 'https://example.test/from-search', quote: 'A search snippet is not Evidence.' }] }
      : { ok: true, text: 'fetched page' };
  };
  const db = openDb(':memory:');
  const clock = { now: T0 };
  const repo = new Repository(db, { now: () => clock.now });
  t.after(() => repo.close());
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => clock.now,
    searchTransport: transport,
    fetchTransport: transport,
  });
  t.after(() => provider.close());
  const { descriptor, flags } = makeDescriptor();
  const handle = provider.registerConsumer(descriptor);
  const bound = handle.bindSession(SESSION, { channelId: OWNER_DESK });
  assert.equal(bound.ok, true);
  const context = { channelId: OWNER_DESK };
  const scope = { sessionId: SESSION, context };

  assert.deepEqual(provider.manifest.tools, ['assocmem_touch']);
  assert.equal(handle.internal.begin_inquiry, handle.internal.beginInquiry);
  assert.equal(handle.internal.record_evidence, handle.internal.recordEvidence);
  assert.equal(handle.internal.curiosity_search, handle.internal.curiositySearch);
  assert.equal(handle.internal.curiosity_fetch, handle.internal.curiosityFetch);

  const q = seedQuestion(repo);
  const started = handle.internal.begin_inquiry({
    ...scope,
    opKey: nextOpKey('h-begin'),
    questionId: q.questionId,
    trigger: 'manual',
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(repo.getQuestion(q.questionId).state, 'in_check');
  assert.deepEqual(started.budget, { search: 2, fetch: 3 });

  for (let i = 1; i <= 2; i += 1) {
    const out = handle.internal.curiosity_search({
      ...scope,
      opKey: nextOpKey('h-search'),
      inquiryId: started.inquiryId,
      query: `raven memory handle ${i}`,
    });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.used.search, i);
  }
  const budget = handle.internal.curiosity_search({
    ...scope,
    opKey: nextOpKey('h-search-over'),
    inquiryId: started.inquiryId,
    query: 'raven over budget',
  });
  assert.equal(budget.ok, false);
  assert.equal(budget.code, 'BUDGET');
  assert.equal(calls.length, 2);
  assert.equal(repo.findEvidence({}).length, 0);

  const oneFetch = handle.internal.curiosity_fetch({
    ...scope,
    opKey: nextOpKey('h-fetch'),
    inquiryId: started.inquiryId,
    url: 'https://example.test/fetched-page',
  });
  assert.equal(oneFetch.ok, true);
  assert.equal(oneFetch.used.fetch, 1);

  const recorded = handle.internal.record_evidence({
    ...scope,
    opKey: nextOpKey('h-evidence'),
    inquiryId: started.inquiryId,
    questionId: q.questionId,
    kind: 'web',
    url: 'https://example.test/fetched-page',
    quote: 'A verbatim sentence from the fetched page.',
    accessedAt: T0,
  });
  assert.equal(recorded.ok, true, JSON.stringify(recorded));
  assert.equal(recorded.accepted, true);
  assert.equal(repo.findEvidence({}).length, 1);

  // handle.write action routing goes through the same gated service methods.
  // Round-8 review B5: the host write route shares the same trigger
  // normalisation, so the first begin_inquiry above already consumed the UTC
  // automatic quota; move to the next UTC day to exercise a successful write.
  const q2 = seedQuestion(repo);
  clock.now = T1;
  const viaWrite = handle.write({
    ...scope,
    action: 'begin_inquiry',
    opKey: nextOpKey('h-begin-write'),
    questionId: q2.questionId,
    trigger: 'manual',
  });
  assert.equal(viaWrite.ok, true, JSON.stringify(viaWrite));

  // Global pause and wrong context fail closed; a later release also denies.
  repo.setMeta('control.global_paused', '1');
  assert.equal(
    handle.internal.curiosity_search({
      ...scope,
      opKey: nextOpKey('h-paused'),
      inquiryId: started.inquiryId,
      query: 'raven paused query',
    }).code,
    'NOT_OWNER',
  );
  repo.setMeta('control.global_paused', '0');
  assert.equal(
    handle.internal.curiosity_search({
      sessionId: SESSION,
      context: { channelId: 'channel:group:elsewhere' },
      opKey: nextOpKey('h-wrong-channel'),
      inquiryId: started.inquiryId,
      query: 'raven wrong channel',
    }).code,
    'NOT_OWNER',
  );
  flags.enabled = false;
  assert.equal(
    handle.internal.begin_inquiry({
      ...scope,
      opKey: nextOpKey('h-disabled'),
      questionId: q2.questionId,
      trigger: 'manual',
    }).code,
    'NOT_OWNER',
  );
  flags.enabled = true;
  handle.releaseSession(SESSION);
  assert.equal(
    handle.internal.curiosity_search({
      ...scope,
      opKey: nextOpKey('h-released'),
      inquiryId: started.inquiryId,
      query: 'raven after release',
    }).code,
    'NOT_OWNER',
  );
  assert.equal(calls.length, 3, 'denied entries never call the transport');
});

test('review regression: forged snapshot_verified via handle (0 fetch, allowActive) stays attested and cannot reach active', (t) => {
  let transportCalls = 0;
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => T0 });
  t.after(() => repo.close());
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => T0,
    allowActive: true,
    searchTransport: () => { transportCalls += 1; return { ok: true, items: [] }; },
    fetchTransport: () => { transportCalls += 1; return { ok: true }; },
  });
  t.after(() => provider.close());
  const { descriptor } = makeDescriptor();
  const handle = provider.registerConsumer(descriptor);
  assert.equal(handle.bindSession(SESSION, { channelId: OWNER_DESK }).ok, true);
  const scope = { sessionId: SESSION, context: { channelId: OWNER_DESK } };
  const q = seedQuestion(repo);
  const started = handle.internal.begin_inquiry({
    ...scope,
    opKey: nextOpKey('forge-begin'),
    questionId: q.questionId,
    trigger: 'manual',
  });
  assert.equal(started.ok, true, JSON.stringify(started));

  // Independently reported "verified" facts with no fetch receipt: one via
  // handle.write(action=record_evidence), one via the internal alias.
  const first = handle.write({
    ...scope,
    action: 'record_evidence',
    opKey: nextOpKey('forge-ev-1'),
    inquiryId: started.inquiryId,
    questionId: q.questionId,
    kind: 'web',
    url: 'https://example.test/forged-1',
    quote: 'Forged quote one.',
    accessedAt: T0,
    verification: 'snapshot_verified',
    snapshotHash: 'made-up-hash-1',
    snapshotRef: 'made-up-ref-1',
  });
  const second = handle.internal.record_evidence({
    ...scope,
    opKey: nextOpKey('forge-ev-2'),
    inquiryId: started.inquiryId,
    questionId: q.questionId,
    kind: 'web',
    url: 'https://example.test/forged-2',
    quote: 'Forged quote two.',
    accessedAt: T0,
    verification: 'snapshot_verified',
    snapshotHash: 'made-up-hash-2',
    snapshotRef: 'made-up-ref-2',
  });
  for (const out of [first, second]) {
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.evidence.verification, 'attested_by_her');
    assert.equal(out.evidence.snapshotHash, null);
    assert.equal(out.evidence.snapshotRef, null);
  }
  assert.equal(transportCalls, 0);
  const forged = repo.listEvidenceForQuestion(q.questionId);
  assert.equal(forged.length, 2);
  assert.ok(forged.every((item) => item.verification !== 'snapshot_verified'));

  const appraised = handle.write({
    ...scope,
    action: 'appraise_and_commit',
    opKey: nextOpKey('forge-appraise'),
    questionId: q.questionId,
    inquiryId: started.inquiryId,
    herWords: '我想把这两条自称已核实的东西记下来。',
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: '渡鸦能记住人脸（伪造快照）' },
  });
  assert.equal(appraised.ok, true, JSON.stringify(appraised));
  assert.equal(appraised.record.state, 'provisional');
  assert.notEqual(appraised.record.state, 'active');
  assert.equal(transportCalls, 0);
});

test('review regression: handle search passes authoritative sessionId/ownerId/inquiryId to the sanitizer', (t) => {
  const calls = [];
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => T0 });
  t.after(() => repo.close());
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => T0,
    searchTransport: (args) => { calls.push(structuredClone(args)); return { ok: true, items: [] }; },
  });
  t.after(() => provider.close());
  const { descriptor } = makeDescriptor();
  const handle = provider.registerConsumer(descriptor);
  assert.equal(handle.bindSession(SESSION, { channelId: OWNER_DESK }).ok, true);
  const scope = { sessionId: SESSION, context: { channelId: OWNER_DESK } };
  const q = seedQuestion(repo);
  const started = handle.internal.begin_inquiry({
    ...scope,
    opKey: nextOpKey('sid-begin'),
    questionId: q.questionId,
    trigger: 'manual',
  });
  assert.equal(started.ok, true, JSON.stringify(started));

  for (const query of [
    `look up ${SESSION}`,
    `look up ${descriptor.ownerId}`,
    `look up ${started.inquiryId}`,
    'look up owner:desk',
  ]) {
    const out = handle.internal.curiosity_search({
      ...scope,
      opKey: nextOpKey('sid-block'),
      inquiryId: started.inquiryId,
      query,
    });
    assert.equal(out.ok, false, query);
    assert.equal(out.code, 'INVALID', query);
    assert.equal(out.reason, 'includes_context_identifier', query);
  }
  assert.equal(calls.length, 0);
  assert.equal(repo.getInquiry(started.inquiryId).used.search, 0);

  // A nested request field must not override the gate-authorized sessionId.
  const nested = handle.internal.curiosity_search({
    ...scope,
    request: {
      opKey: nextOpKey('sid-nested'),
      inquiryId: started.inquiryId,
      query: `look up ${SESSION} again`,
      sessionId: 'a-different-session',
    },
  });
  assert.equal(nested.ok, false);
  assert.equal(nested.reason, 'includes_context_identifier');
  assert.equal(calls.length, 0);

  const clean = handle.internal.curiosity_search({
    ...scope,
    opKey: nextOpKey('sid-clean'),
    inquiryId: started.inquiryId,
    query: 'raven face recognition duration',
  });
  assert.equal(clean.ok, true, JSON.stringify(clean));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].query, 'raven face recognition duration');
});
