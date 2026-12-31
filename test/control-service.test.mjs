import test from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import {
  createControlService,
  CONTROL_AUDIT,
  CONTROL_CODES,
} from '../src/services/control-service.mjs';
import { GLOBAL_PAUSE_META_KEY } from '../src/services/control-flags.mjs';
import { createRecallService } from '../src/services/recall-service.mjs';
import { createWriteService } from '../src/services/write-service.mjs';
import { createProjection, createTurnState } from '../src/services/projection.mjs';
import { createAssociativeMemoryProvider, PROVIDER_ID } from '../src/provider/associative-memory-provider.mjs';
import { createFakeAssociativeMemoryService } from '../src/contract/fake-associative-memory-service.mjs';
import { loadAssociativeMemoryContract } from '../src/contract/fish-contract-loader.mjs';

const loaded = await loadAssociativeMemoryContract();
const allowMissingContract = process.env.M0_ALLOW_MISSING_CONTRACT === '1';
const contractTest = (name, fn) => {
  if (loaded) return test(name, fn);
  if (allowMissingContract) {
    return test(name, { skip: 'real fish contract missing (M0_ALLOW_MISSING_CONTRACT=1)' }, fn);
  }
  return test(name, () => {
    assert.fail('M0 contract gate: real fish memory contract module is missing');
  });
};

const NOW = '2026-12-27T04:00:00.000Z';
const REVIEW_AT = '2027-01-26T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const RAVEN_GIST = '渡鸦能记住人脸，实验记录持续数年';
const BEE_GIST = '蜜蜂能认路，还会跳八字舞';
const RAVEN_WORDS = '原来能记好几年，不过实验只有 12 只鸟';
const BEE_WORDS = '蜜蜂会跳八字舞';

let seedSeq = 0;
let idSeq = 0;

function nextId(prefix) {
  idSeq += 1;
  return `${prefix}_c${idSeq}`;
}

function ownerReq(extra = {}) {
  return {
    sessionId: 'desk-1',
    context: { channelId: OWNER_DESK },
    ...extra,
  };
}

function createHarness(t) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  const write = createWriteService({ store: repo, now: () => NOW, newId: nextId });
  const recall = createRecallService({ store: repo, now: () => NOW });
  const control = createControlService({
    store: repo,
    now: () => NOW,
    newId: nextId,
    sensitiveCards: write.sensitiveCards,
  });
  return { db, repo, write, recall, control };
}

function seedEvidence(repo, questionId, key) {
  const inquiryId = `${key}-inquiry`;
  repo.insertInquiry({
    id: inquiryId,
    questionId,
    trigger: 'manual',
    state: 'ready',
    budget: { search: 2, fetch: 3 },
    used: { search: 0, fetch: 0 },
    steps: [],
    policyVersion: 'test',
    startedAt: NOW,
    endedAt: null,
    stopReason: null,
    createdAt: NOW,
    updatedAt: NOW,
  });
  return repo.insertEvidence({
    id: `${key}-evidence`,
    questionId,
    inquiryId,
    kind: 'said',
    url: null,
    title: '她说过的话',
    quote: `她说：渡鸦能记好几年（${key}）`,
    accessedAt: NOW,
    verification: 'attested_by_her',
    snapshotHash: null,
    snapshotRef: null,
    sourceRef: `${key}-source`,
    credibility: 0.5,
    staleAt: null,
    supersedes: null,
    state: 'active',
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function seedTouch(repo, record, key) {
  return repo.insertTouch({
    id: `${key}-touch`,
    recordId: record.recordId,
    questionId: record.questionId,
    inquiryId: null,
    evidenceId: record.evidence ? record.evidence.id : null,
    via: 'explore',
    success: true,
    attestation: 'self_report',
    at: NOW,
    opKey: `${key}-touch-op`,
    sourceRef: `${key}-touch-source`,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function seedRecord(h, options = {}) {
  seedSeq += 1;
  const key = options.key ?? `seed${seedSeq}`;
  const opened = h.write.openQuestion({
    opKey: `${key}-open`,
    herWords: options.questionWords ?? `渡鸦真的记得住人脸吗？${key}`,
    whyInteresting: '我想知道渡鸦能记多久',
    gap: { known: ['渡鸦会认人'], missing: `能记多久 ${key}` },
    whyNow: '这一轮她自己问起',
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  let evidence = null;
  if (options.withEvidence === true) evidence = seedEvidence(h.repo, opened.questionId, key);
  const appraised = h.write.appraiseAndCommit({
    opKey: `${key}-appraise`,
    questionId: opened.questionId,
    herWords: options.herWords ?? RAVEN_WORDS,
    curious: true,
    decision: 'commit',
    candidate: {
      kind: 'semantic',
      gist: options.gist ?? RAVEN_GIST,
    },
    ...(options.sensitivity === undefined ? {} : { sensitivity: options.sensitivity }),
  });
  assert.equal(appraised.ok, true, JSON.stringify(appraised));
  // M1-07: a sensitive appraisal now arrives as a pending card; the owner's
  // accept completes the normal write. seedRecord wants the final record, so
  // accept any pending card through the owner control plane.
  let final = appraised;
  if (appraised.pending === true) {
    const resolved = h.control.resolveSensitiveCard(ownerReq({
      cardId: appraised.cardId,
      action: 'accept',
      by: 'owner',
    }));
    assert.equal(resolved.ok, true, JSON.stringify(resolved));
    final = resolved.writeResult;
  }
  const seeded = {
    opened,
    appraised: final,
    recordId: final.recordId,
    questionId: opened.questionId,
    appraisalId: final.appraisalId,
    evidence,
  };
  if (options.withTouch === true) seeded.touch = seedTouch(h.repo, seeded, key);
  return seeded;
}

// ---------------------------------------------------------------------------

test('control: the owner gate blocks non-owner calls for every method without touching state', (t) => {
  const h = createHarness(t);
  const seeded = seedRecord(h, { key: 'guard' });
  const auditCount = h.repo.findAudits({}).length;
  const before = structuredClone(h.repo.getRecord(seeded.recordId));

  const deniedCalls = [
    h.control.list({}),
    h.control.list(ownerReq({ context: { channelId: 'group:g1' } })),
    h.control.search(ownerReq({ context: { channelId: 'owner:other' }, query: '渡鸦' })),
    h.control.get(ownerReq({ context: { channelId: 'group:g1' }, id: seeded.recordId })),
    h.control.whyRemembered(ownerReq({ context: { channelId: 'group:g1' }, recordId: seeded.recordId })),
    h.control.pauseRecord(ownerReq({ context: { channelId: 'group:g1' }, opKey: 'guard-pause', recordId: seeded.recordId })),
    h.control.resumeRecord(ownerReq({ context: { channelId: 'group:g1' }, opKey: 'guard-resume', recordId: seeded.recordId })),
    h.control.pinRecord(ownerReq({ context: { channelId: 'group:g1' }, opKey: 'guard-pin', recordId: seeded.recordId })),
    h.control.unpinRecord(ownerReq({ context: { channelId: 'group:g1' }, opKey: 'guard-unpin', recordId: seeded.recordId })),
    h.control.deleteRecord(ownerReq({ context: { channelId: 'group:g1' }, opKey: 'guard-delete', recordId: seeded.recordId })),
    h.control.retractRecord(ownerReq({ context: { channelId: 'group:g1' }, opKey: 'guard-retract', recordId: seeded.recordId })),
    h.control.addDoNotMention(ownerReq({
      context: { channelId: 'group:g1' },
      opKey: 'guard-dnm',
      scope: OWNER_DESK,
      target: { kind: 'term', ref: '渡鸦' },
    })),
    h.control.revokeDoNotMention(ownerReq({ context: { channelId: 'group:g1' }, opKey: 'guard-dnm-revoke', id: 'x' })),
    h.control.pauseGlobal(ownerReq({ context: { channelId: 'group:g1' }, opKey: 'guard-global-pause' })),
    h.control.resumeGlobal(ownerReq({ context: { channelId: 'group:g1' }, opKey: 'guard-global-resume' })),
    h.control.globalState(ownerReq({ context: { channelId: 'group:g1' } })),
    h.control.listDoNotMentions(ownerReq({ context: { channelId: 'group:g1' } })),
    h.control.listAudit(ownerReq({ context: { channelId: 'group:g1' } })),
  ];
  for (const result of deniedCalls) {
    assert.equal(result.ok, false);
    assert.equal(result.code, CONTROL_CODES.NOT_OWNER);
  }
  assert.deepEqual(h.control.list({}).records, []);
  assert.deepEqual(h.control.listDoNotMentions({}).doNotMentions, []);
  assert.deepEqual(h.control.listAudit({}).audits, []);

  // Rejected calls did not write records, audits, DNM rows, meta or opKey.
  assert.deepEqual(h.repo.getRecord(seeded.recordId), before);
  assert.equal(h.repo.findAudits({}).length, auditCount);
  assert.equal(h.repo.getIdempotency('guard-pause'), null);
  assert.equal(h.repo.findDoNotMentions({}).length, 0);
  assert.equal(h.repo.getMeta(GLOBAL_PAUSE_META_KEY), null);

  // The injected Session-Gate-style authorize is authoritative.
  let calls = 0;
  const injected = createControlService({
    store: h.repo,
    now: () => NOW,
    authorize: (request) => {
      calls += 1;
      return request.allowedByGate === true ? { allowed: true } : { allowed: false, reason: 'test' };
    },
  });
  assert.equal(injected.list({ allowedByGate: true }).ok, true);
  assert.equal(injected.list({}).code, CONTROL_CODES.NOT_OWNER);
  assert.ok(calls >= 2);

  // A promise from authorize is treated as a denial (fail closed).
  const asyncAuthorize = createControlService({
    store: h.repo,
    now: () => NOW,
    authorize: async () => true,
  });
  assert.equal(asyncAuthorize.list(ownerReq()).code, CONTROL_CODES.NOT_OWNER);
});

test('control: owner list/search projects the required fields + source and stays read-only', (t) => {
  const h = createHarness(t);
  const raven = seedRecord(h, { key: 'list-raven' });
  const bee = seedRecord(h, {
    key: 'list-bee',
    gist: BEE_GIST,
    questionWords: '蜜蜂怎么认路？',
    herWords: BEE_WORDS,
    sensitivity: 'family',
  });
  const before = structuredClone(h.repo.findRecords({}));
  const auditsBefore = h.repo.findAudits({}).length;

  const all = h.control.list(ownerReq());
  assert.equal(all.ok, true);
  assert.equal(all.records.length, 2);
  assert.equal(all.total, 2);
  assert.equal(all.count, 2);
  assert.equal(all.globalPaused, false);
  const item = all.records.find((row) => row.id === raven.recordId);
  for (const field of [
    'gist', 'herWords', 'confidence', 'curiosityState', 'lastTouchedAt', 'sensitivity',
    'state', 'paused', 'source',
  ]) {
    assert.ok(Object.hasOwn(item, field), `list item must include ${field}`);
  }
  assert.equal(item.gist, RAVEN_GIST);
  assert.equal(item.herWords, RAVEN_WORDS);
  assert.equal(item.confidence, 0.3);
  assert.equal(item.curiosityState, 'fresh');
  assert.equal(item.lastTouchedAt, NOW);
  assert.equal(item.touchCount, 0);
  assert.equal(item.sensitivity, 'none');
  assert.equal(item.paused, false);
  assert.equal(item.source.questionId, raven.questionId);
  assert.deepEqual(item.source.evidenceIds, []);
  assert.equal(item.source.anchor, null);
  const beeItem = all.records.find((row) => row.id === bee.recordId);
  assert.equal(beeItem.sensitivity, 'family');

  assert.deepEqual(h.control.search(ownerReq({ query: '渡鸦' })).records.map((row) => row.id), [raven.recordId]);
  assert.equal(h.control.list(ownerReq({ query: '渡鸦' })).records.length, 1);
  assert.equal(h.control.list(ownerReq({ query: '不存在的关键词' })).records.length, 0);
  assert.equal(h.control.list(ownerReq({ query: raven.recordId })).records.length, 1);
  assert.equal(h.control.list(ownerReq({ sensitivity: 'family' })).records.length, 1);
  assert.equal(h.control.list(ownerReq({ sensitivity: 'none' })).records.length, 1);
  assert.equal(h.control.list(ownerReq({ entry: 'anchor' })).records.length, 0);
  assert.equal(h.control.list(ownerReq({ state: 'forgotten' })).records.length, 0);

  const limited = h.control.list(ownerReq({ limit: 1 }));
  assert.equal(limited.count, 1);
  assert.equal(limited.total, 2);
  const paged = h.control.list(ownerReq({ limit: 1, offset: 1 }));
  assert.equal(paged.count, 1);
  assert.equal(paged.total, 2);
  assert.notEqual(limited.records[0].id, paged.records[0].id);

  const one = h.control.get(ownerReq({ id: raven.recordId }));
  assert.equal(one.ok, true);
  assert.equal(one.record.id, raven.recordId);
  assert.equal(one.record.gist, RAVEN_GIST);
  assert.equal(h.control.get(ownerReq({ id: 'does-not-exist' })).ok, false);

  // 50 reads: no record / audit / touch / meta change.
  for (let index = 0; index < 50; index += 1) h.control.list(ownerReq({ query: '渡鸦' }));
  assert.deepEqual(h.repo.findRecords({}), before);
  assert.equal(h.repo.findAudits({}).length, auditsBefore);
  assert.equal(h.repo.findTouches({}).length, 0);
  assert.equal(h.repo.getMeta(GLOBAL_PAUSE_META_KEY), null);
});

test('control: pause skips recall/read and does not touch; resume brings the record back; audits exist', (t) => {
  const h = createHarness(t);
  const seeded = seedRecord(h, { key: 'pause' });
  const recordId = seeded.recordId;
  assert.ok(h.recall.recall(ownerReq({ query: '渡鸦', topK: 5 })).hits.some((hit) => hit.record.id === recordId));

  const before = structuredClone(h.repo.getRecord(recordId));
  const auditCount = h.repo.findAudits({}).length;
  const paused = h.control.pauseRecord(ownerReq({
    opKey: 'pause-op-1',
    recordId,
    reason: '先别自动提',
  }));
  assert.equal(paused.ok, true);
  assert.equal(paused.recordId, recordId);
  assert.equal(paused.changed, true);
  assert.equal(paused.replayed, false);
  assert.equal(paused.record.paused, true);

  const after = h.repo.getRecord(recordId);
  assert.equal(after.paused, true);
  for (const field of ['lastTouchedAt', 'touchCount', 'curiosityState', 'state', 'herWords', 'gist']) {
    assert.deepEqual(after[field], before[field], `pause must not change ${field}`);
  }
  assert.equal(h.repo.findTouches({}).length, 0, 'pause is not a touch');

  const skipped = h.recall.recall(ownerReq({ query: '渡鸦', topK: 5 }));
  assert.equal(skipped.ok, true);
  assert.deepEqual(skipped.hits, []);
  assert.deepEqual(skipped.files, []);
  assert.equal(h.recall.read(ownerReq({ id: recordId })), null);
  assert.ok(h.repo.getRecord(recordId), 'pause is not a delete');

  // The owner can still see and explain a paused record.
  const listed = h.control.list(ownerReq({ query: '渡鸦' }));
  assert.equal(listed.records.length, 1);
  assert.equal(listed.records[0].paused, true);
  assert.equal(h.control.get(ownerReq({ id: recordId })).record.paused, true);
  assert.equal(h.control.whyRemembered(ownerReq({ recordId })).ok, true);

  const pausedAudit = h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_PAUSED })[0];
  assert.ok(pausedAudit);
  assert.equal(pausedAudit.actor, 'owner');
  assert.equal(pausedAudit.objectType, 'am_record');
  assert.equal(pausedAudit.objectId, recordId);
  assert.match(pausedAudit.beforeHash, /^[0-9a-f]{64}$/);
  assert.match(pausedAudit.afterHash, /^[0-9a-f]{64}$/);
  assert.equal(pausedAudit.note, 'paused=true');
  assert.equal(h.repo.findAudits({}).length, auditCount + 1);

  // Same opKey + same payload replays without another audit row.
  const replay = h.control.pauseRecord(ownerReq({ opKey: 'pause-op-1', recordId, reason: '先别自动提' }));
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.recordId, recordId);
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_PAUSED }).length, 1);

  const resumed = h.control.resumeRecord(ownerReq({ opKey: 'resume-op-1', recordId }));
  assert.equal(resumed.ok, true);
  assert.equal(resumed.changed, true);
  assert.equal(resumed.record.paused, false);
  assert.equal(h.repo.getRecord(recordId).paused, false);
  assert.ok(h.recall.recall(ownerReq({ query: '渡鸦', topK: 5 })).hits.some((hit) => hit.record.id === recordId));
  assert.ok(h.recall.read(ownerReq({ id: recordId })));
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_RESUMED }).length, 1);
  assert.equal(h.repo.findTouches({}).length, 0);

  // A second resume is a no-op (no audit); missing opKey / missing record are INVALID.
  const noopResume = h.control.resumeRecord(ownerReq({ opKey: 'resume-op-2', recordId }));
  assert.equal(noopResume.ok, true);
  assert.equal(noopResume.changed, false);
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_RESUMED }).length, 1);
  assert.equal(h.control.pauseRecord(ownerReq({ recordId })).code, CONTROL_CODES.INVALID);
  assert.equal(h.control.pauseRecord(ownerReq({ opKey: 'pause-missing', recordId: 'nope' })).code, CONTROL_CODES.INVALID);
});

test('control: anchor pin/unpin through the owner control plane sets only pinned, is audited, and is not a touch', (t) => {
  const h = createHarness(t);
  const anchor = h.write.recordAnchor({
    opKey: 'pin-anchor-create',
    anchorKind: 'preference',
    gist: '周末上午不要提醒我开会',
    anchorSourceRef: 'owner-message:pin-test',
    ownerConfirmed: true,
    reviewAt: REVIEW_AT,
  });
  assert.equal(anchor.ok, true, JSON.stringify(anchor));
  const recordId = anchor.recordId;
  assert.equal(h.repo.getRecord(recordId).pinned, false);
  assert.equal(h.repo.getRecord(recordId).entry, 'anchor');
  assert.equal(h.repo.findTouches({}).length, 0);

  const pinned = h.control.pinRecord(ownerReq({ opKey: 'pin-anchor-1', recordId }));
  assert.equal(pinned.ok, true, JSON.stringify(pinned));
  assert.equal(pinned.changed, true);
  assert.equal(pinned.record.pinned, true);
  assert.equal(h.repo.getRecord(recordId).pinned, true);
  assert.equal(h.repo.getRecord(recordId).touchCount, 0);
  assert.equal(h.repo.findTouches({}).length, 0);
  const pinAudit = h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_PINNED });
  assert.equal(pinAudit.length, 1);
  assert.equal(pinAudit[0].objectId, recordId);
  assert.equal(pinAudit[0].note, 'pinned=true');
  assert.match(pinAudit[0].beforeHash, /^[0-9a-f]{64}$/);

  const pinReplay = h.control.pinRecord(ownerReq({ opKey: 'pin-anchor-1', recordId }));
  assert.equal(pinReplay.ok, true);
  assert.equal(pinReplay.replayed, true);
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_PINNED }).length, 1);
  const pinAgain = h.control.pinRecord(ownerReq({ opKey: 'pin-anchor-2', recordId }));
  assert.equal(pinAgain.ok, true);
  assert.equal(pinAgain.changed, false);
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_PINNED }).length, 1);

  const unpinned = h.control.unpinRecord(ownerReq({ opKey: 'unpin-anchor-1', recordId }));
  assert.equal(unpinned.ok, true);
  assert.equal(unpinned.changed, true);
  assert.equal(unpinned.record.pinned, false);
  const unpinAudit = h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_UNPINNED });
  assert.equal(unpinAudit.length, 1);
  assert.equal(unpinAudit[0].note, 'pinned=false');
  const unpinAgain = h.control.unpinRecord(ownerReq({ opKey: 'unpin-anchor-2', recordId }));
  assert.equal(unpinAgain.ok, true);
  assert.equal(unpinAgain.changed, false);

  // Denials and deleted rows cannot be pinned; a missing opKey stays INVALID.
  assert.equal(
    h.control.pinRecord(ownerReq({ context: { channelId: 'group:g1' }, opKey: 'pin-denied', recordId })).code,
    CONTROL_CODES.NOT_OWNER,
  );
  assert.equal(h.control.pinRecord(ownerReq({ opKey: 'pin-missing', recordId: 'nope' })).code, CONTROL_CODES.INVALID);
  assert.equal(h.control.pinRecord(ownerReq({ recordId })).code, CONTROL_CODES.INVALID);
  h.control.deleteRecord(ownerReq({ opKey: 'pin-anchor-forget', recordId }));
  assert.equal(h.control.pinRecord(ownerReq({ opKey: 'pin-forgotten', recordId })).code, CONTROL_CODES.INVALID);
});

test('control: delete writes a tombstone and hides read/recall; retract keeps provenance but also hides recall', (t) => {
  const h = createHarness(t);
  const doomed = seedRecord(h, { key: 'forget' });
  const kept = seedRecord(h, {
    key: 'retract',
    gist: BEE_GIST,
    questionWords: '蜜蜂怎么认路？',
    herWords: BEE_WORDS,
  });

  const deleted = h.control.deleteRecord(ownerReq({
    opKey: 'forget-1',
    recordId: doomed.recordId,
    reason: '主人要求忘记',
  }));
  assert.equal(deleted.ok, true);
  assert.equal(deleted.changed, true);
  assert.equal(deleted.state, 'forgotten');
  assert.equal(h.repo.getRecord(doomed.recordId).state, 'forgotten');
  const tombstone = h.repo.getTombstone(doomed.recordId);
  assert.ok(tombstone);
  assert.equal(tombstone.action, 'forget');
  assert.equal(tombstone.at, NOW);
  assert.match(tombstone.reasonHash, /^[0-9a-f]{64}$/);
  assert.equal(String(tombstone.reasonHash).includes('主人'), false);

  assert.equal(h.recall.read(ownerReq({ id: doomed.recordId })), null);
  assert.equal(h.recall.recall(ownerReq({ query: '渡鸦 能记住人脸', topK: 10 })).hits.length, 0);
  assert.equal(h.control.list(ownerReq()).records.some((row) => row.id === doomed.recordId), false);
  assert.equal(h.control.get(ownerReq({ id: doomed.recordId })).code, CONTROL_CODES.INVALID);
  assert.equal(h.control.whyRemembered(ownerReq({ recordId: doomed.recordId })).code, CONTROL_CODES.INVALID);

  const forgottenAudits = h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_FORGOTTEN });
  assert.equal(forgottenAudits.length, 1);
  assert.equal(forgottenAudits[0].objectId, doomed.recordId);
  assert.equal(forgottenAudits[0].actor, 'owner');
  assert.equal(JSON.stringify(forgottenAudits[0]).includes('渡鸦'), false);
  assert.equal(JSON.stringify(forgottenAudits[0]).includes(RAVEN_WORDS), false);

  // Replay does not add an audit; a new opKey on an already forgotten row is a no-op.
  const replay = h.control.deleteRecord(ownerReq({ opKey: 'forget-1', recordId: doomed.recordId, reason: '主人要求忘记' }));
  assert.equal(replay.replayed, true);
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_FORGOTTEN }).length, 1);
  const again = h.control.delete(ownerReq({ opKey: 'forget-2', recordId: doomed.recordId }));
  assert.equal(again.ok, true);
  assert.equal(again.changed, false);
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_FORGOTTEN }).length, 1);
  assert.equal(h.control.pauseRecord(ownerReq({ opKey: 'forget-pause', recordId: doomed.recordId })).code, CONTROL_CODES.INVALID);
  assert.equal(h.control.retractRecord(ownerReq({ opKey: 'forget-retract', recordId: doomed.recordId })).code, CONTROL_CODES.INVALID);

  const retracted = h.control.retractRecord(ownerReq({ opKey: 'retract-1', recordId: kept.recordId }));
  assert.equal(retracted.ok, true);
  assert.equal(retracted.changed, true);
  assert.equal(h.repo.getRecord(kept.recordId).state, 'retracted');
  assert.equal(h.repo.getTombstone(kept.recordId), null);
  assert.equal(h.recall.read(ownerReq({ id: kept.recordId })), null);
  assert.equal(h.recall.recall(ownerReq({ query: '蜜蜂', topK: 10 })).hits.length, 0);
  const keptRow = h.control.list(ownerReq()).records.find((row) => row.id === kept.recordId);
  assert.ok(keptRow);
  assert.equal(keptRow.state, 'retracted');
  assert.equal(h.control.whyRemembered(ownerReq({ recordId: kept.recordId })).ok, true);
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_RETRACTED }).length, 1);
});

test('control: DoNotMention add/list/revoke filters recall, read and projection without deleting the record', (t) => {
  const h = createHarness(t);
  const raven = seedRecord(h, { key: 'dnm-raven' });
  const bee = seedRecord(h, {
    key: 'dnm-bee',
    gist: BEE_GIST,
    questionWords: '蜜蜂怎么认路？',
    herWords: BEE_WORDS,
  });

  const added = h.control.addDoNotMention(ownerReq({
    opKey: 'dnm-add-1',
    scope: OWNER_DESK,
    target: { kind: 'term', ref: '渡鸦' },
    source: 'owner',
  }));
  assert.equal(added.ok, true);
  assert.equal(added.changed, true);
  const entry = added.doNotMention;
  assert.equal(entry.state, 'active');
  assert.equal(entry.scope, OWNER_DESK);
  assert.equal(entry.source, 'owner');
  assert.equal(entry.expiresAt, null);
  assert.equal(entry.revokedAt, null);
  assert.deepEqual(entry.target, { kind: 'term', ref: '渡鸦' });

  const dnmAudits = h.repo.findAudits({ action: CONTROL_AUDIT.DO_NOT_MENTION_ADDED });
  assert.equal(dnmAudits.length, 1);
  assert.equal(JSON.stringify(dnmAudits[0]).includes('渡鸦'), false, 'audit never stores the term text');

  const filtered = h.recall.recall(ownerReq({ query: '渡鸦 蜜蜂', topK: 10 }));
  assert.deepEqual(filtered.hits.map((hit) => hit.record.id), [bee.recordId]);
  assert.equal(h.recall.read(ownerReq({ id: raven.recordId })), null);
  assert.ok(h.recall.read(ownerReq({ id: bee.recordId })));

  // Projection consumes the already-filtered recall output: nothing of the raven leaks.
  const projection = createProjection();
  const projected = projection.project({
    hits: filtered.hits,
    questions: filtered.questions,
    turnId: 'turn-dnm',
    turnState: createTurnState('turn-dnm'),
  });
  assert.equal(projected.text.includes('渡鸦'), false);
  assert.equal(projected.clues.some((clue) => clue.id === raven.recordId), false);

  // DoNotMention only filters: the record (and the owner's list) still has it.
  assert.equal(h.repo.getRecord(raven.recordId).state, 'provisional');
  assert.ok(h.control.list(ownerReq()).records.some((row) => row.id === raven.recordId));
  const listed = h.control.listDoNotMentions(ownerReq());
  assert.equal(listed.ok, true);
  assert.equal(listed.doNotMentions.length, 1);
  assert.equal(listed.doNotMentions[0].id, entry.id);
  assert.equal(listed.doNotMentions[0].activeNow, true);

  // Duplicate active entry → deduped, no new row / audit.
  const duplicate = h.control.addDoNotMention(ownerReq({
    opKey: 'dnm-add-2',
    scope: OWNER_DESK,
    target: { kind: 'term', ref: '渡鸦' },
    source: 'owner',
  }));
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.deduped, true);
  assert.equal(duplicate.changed, false);
  assert.equal(h.repo.findDoNotMentions({}).length, 1);

  const revoked = h.control.revokeDoNotMention(ownerReq({ opKey: 'dnm-revoke-1', id: entry.id }));
  assert.equal(revoked.ok, true);
  assert.equal(revoked.changed, true);
  assert.equal(revoked.doNotMention.state, 'revoked');
  assert.equal(revoked.doNotMention.revokedAt, NOW);
  assert.ok(h.recall.recall(ownerReq({ query: '渡鸦 蜜蜂', topK: 10 })).hits.some((hit) => hit.record.id === raven.recordId));
  assert.ok(h.recall.read(ownerReq({ id: raven.recordId })));
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.DO_NOT_MENTION_REVOKED }).length, 1);

  // Expired entries do not filter, and listDoNotMentions marks them.
  const expired = h.control.addDoNotMention(ownerReq({
    opKey: 'dnm-expired-1',
    scope: OWNER_DESK,
    target: { kind: 'term', ref: '渡鸦' },
    expiresAt: '2026-12-01T00:00:00.000Z',
  }));
  assert.equal(expired.ok, true);
  assert.ok(h.recall.recall(ownerReq({ query: '渡鸦', topK: 10 })).hits.some((hit) => hit.record.id === raven.recordId));
  const expiredRow = h.control.listDoNotMentions(ownerReq({ state: 'active' })).doNotMentions
    .find((row) => row.id === expired.doNotMention.id);
  assert.equal(expiredRow.activeNow, false);
  assert.equal(expiredRow.expired, true);
  assert.equal(h.control.revokeDoNotMention(ownerReq({ opKey: 'dnm-expired-revoke', id: expired.doNotMention.id })).ok, true);

  // A scope outside this session/channel does not apply.
  const otherScope = h.control.addDoNotMention(ownerReq({
    opKey: 'dnm-other-scope',
    scope: 'session:someone-else',
    target: { kind: 'record', ref: bee.recordId },
  }));
  assert.equal(otherScope.ok, true);
  assert.ok(h.recall.read(ownerReq({ id: bee.recordId })));
  h.control.revokeDoNotMention(ownerReq({ opKey: 'dnm-other-scope-revoke', id: otherScope.doNotMention.id }));

  // A record target blocks that record everywhere.
  const byRecord = h.control.addDoNotMention(ownerReq({
    opKey: 'dnm-record-1',
    scope: OWNER_DESK,
    target: { kind: 'record', ref: bee.recordId },
  }));
  assert.equal(byRecord.ok, true);
  assert.equal(h.recall.read(ownerReq({ id: bee.recordId })), null);
  assert.equal(h.recall.recall(ownerReq({ query: '蜜蜂', topK: 10 })).hits.length, 0);

  // Validation / missing fields never mutate anything.
  assert.equal(h.control.addDoNotMention(ownerReq({
    opKey: 'dnm-bad-kind', scope: OWNER_DESK, target: { kind: 'nope', ref: 'x' },
  })).code, CONTROL_CODES.INVALID);
  assert.equal(h.control.addDoNotMention(ownerReq({
    opKey: 'dnm-bad-source', scope: OWNER_DESK, target: { kind: 'term', ref: 'x' }, source: 'system',
  })).code, CONTROL_CODES.INVALID);
  assert.equal(h.control.addDoNotMention(ownerReq({
    scope: OWNER_DESK, target: { kind: 'term', ref: 'x' },
  })).code, CONTROL_CODES.INVALID);
  assert.equal(h.control.revokeDoNotMention(ownerReq({ opKey: 'dnm-bad-revoke', id: 'missing' })).code, CONTROL_CODES.INVALID);
});

test('control: whyRemembered returns question → appraisal → evidence → touch plus audit and anchor provenance', (t) => {
  const h = createHarness(t);
  const seeded = seedRecord(h, { key: 'why', withEvidence: true, withTouch: true });
  const before = structuredClone(h.repo.getRecord(seeded.recordId));
  const auditsBefore = h.repo.findAudits({}).length;

  const why = h.control.whyRemembered(ownerReq({ recordId: seeded.recordId }));
  assert.equal(why.ok, true);
  assert.equal(why.record.id, seeded.recordId);
  assert.equal(why.question.id, seeded.questionId);
  assert.equal(why.question.herWords, seeded.opened.question.herWords);
  assert.equal(why.interest.id, seeded.opened.interest.id);
  assert.ok(why.appraisal);
  assert.equal(why.appraisal.recordId, seeded.recordId);
  assert.ok(why.appraisals.length >= 1);
  assert.equal(why.evidence.length, 1);
  assert.equal(why.evidence[0].id, seeded.evidence.id);
  assert.ok(why.evidence[0].quote.length > 0);
  assert.equal(why.touches.length, 1);
  assert.equal(why.touches[0].id, seeded.touch.id);
  assert.equal(why.touches[0].via, 'explore');
  assert.equal(why.touches[0].success, true);
  assert.equal(why.anchor, null);
  assert.equal(why.why.evidence[0].id, seeded.evidence.id);

  const kinds = why.chain.map((step) => step.kind);
  for (const kind of ['question', 'appraisal', 'evidence', 'touch', 'record']) {
    assert.ok(kinds.includes(kind), `chain must include ${kind}`);
  }
  assert.ok(kinds.indexOf('question') < kinds.indexOf('appraisal'));
  assert.ok(kinds.indexOf('appraisal') < kinds.indexOf('evidence'));
  assert.ok(kinds.indexOf('evidence') < kinds.indexOf('touch'));
  assert.ok(kinds.indexOf('touch') < kinds.indexOf('record'));

  const auditActions = new Set(why.audits.map((row) => row.action));
  for (const action of ['question_opened', 'appraisal_recorded', 'record_created']) {
    assert.ok(auditActions.has(action), `why audit must include ${action}`);
  }
  assert.ok(why.audits.every((row) => typeof row.id === 'string'));

  // whyRemembered is a pure read: no record / audit / touch changed.
  assert.deepEqual(h.repo.getRecord(seeded.recordId), before);
  assert.equal(h.repo.findAudits({}).length, auditsBefore);
  assert.equal(h.repo.findTouches({}).length, 1);
  assert.equal(h.control.why_remembered(ownerReq({ id: seeded.recordId })).ok, true);
  assert.equal(h.control.whyRemembered(ownerReq({ recordId: 'missing' })).code, CONTROL_CODES.INVALID);

  // Anchor provenance is anchor fields + audit, not a question chain.
  const anchor = h.write.recordAnchor({
    opKey: 'why-anchor-1',
    anchorKind: 'preference',
    gist: '别用太多术语',
    anchorSourceRef: 'owner-msg-1',
    ownerConfirmed: true,
    reviewAt: REVIEW_AT,
  });
  assert.equal(anchor.ok, true);
  const anchorWhy = h.control.whyRemembered(ownerReq({ recordId: anchor.recordId }));
  assert.equal(anchorWhy.ok, true);
  assert.equal(anchorWhy.question, null);
  assert.equal(anchorWhy.anchor.anchorKind, 'preference');
  assert.equal(anchorWhy.anchor.anchorSourceRef, 'owner-msg-1');
  assert.equal(anchorWhy.anchor.ownerConfirmed, true);
  assert.equal(anchorWhy.anchor.reviewAt, REVIEW_AT);
  assert.ok(anchorWhy.chain.some((step) => step.kind === 'anchor'));
  assert.ok(anchorWhy.chain.some((step) => step.kind === 'record'));
  assert.ok(anchorWhy.audits.some((row) => row.action === 'anchor_recorded'));
  const anchorSummary = h.control.get(ownerReq({ id: anchor.recordId })).record;
  assert.equal(anchorSummary.source.anchor.anchorKind, 'preference');

  // A curiosity record without evidence / touch still has a valid (shorter) chain.
  const plain = seedRecord(h, { key: 'why-plain' });
  const plainWhy = h.control.whyRemembered(ownerReq({ recordId: plain.recordId }));
  assert.equal(plainWhy.ok, true);
  assert.deepEqual(plainWhy.evidence, []);
  assert.deepEqual(plainWhy.touches, []);
  assert.ok(plainWhy.chain.some((step) => step.kind === 'appraisal'));
});

test('control: global pause blocks automatic recall/read/write but the control plane stays available', (t) => {
  const h = createHarness(t);
  const seeded = seedRecord(h, { key: 'global', withEvidence: true });
  assert.equal(h.control.globalState(ownerReq()).paused, false);
  assert.equal(h.control.isGloballyPaused(), false);

  const paused = h.control.pauseGlobal(ownerReq({ opKey: 'global-pause-1', reason: '主人先停一停' }));
  assert.equal(paused.ok, true);
  assert.equal(paused.paused, true);
  assert.equal(paused.changed, true);
  assert.equal(h.control.isGloballyPaused(), true);
  assert.equal(h.repo.getMeta(GLOBAL_PAUSE_META_KEY), '1');
  assert.equal(h.control.globalState(ownerReq()).paused, true);

  const blockedRecall = h.recall.recall(ownerReq({ query: '渡鸦', topK: 5 }));
  assert.equal(blockedRecall.ok, false);
  assert.equal(blockedRecall.code, CONTROL_CODES.NOT_OWNER);
  assert.deepEqual(blockedRecall.hits, []);
  assert.deepEqual(blockedRecall.files, []);
  assert.deepEqual(blockedRecall.errors, ['NOT_OWNER']);
  assert.equal(h.recall.read(ownerReq({ id: seeded.recordId })), null);
  const projected = createProjection().project({
    hits: blockedRecall.hits,
    questions: blockedRecall.questions,
    turnId: 'turn-global',
  });
  assert.equal(projected.text, '');
  assert.deepEqual(projected.clues, []);

  // Write gateways fail closed before claiming an opKey or writing anything.
  const pendingOpen = {
    opKey: 'global-open-1',
    herWords: '暂停时不该开新问题',
    whyInteresting: '暂停测试',
    gap: { known: [], missing: '暂停时的新缺口' },
    whyNow: '这一轮她自己问起',
  };
  const blockedOpen = h.write.openQuestion(pendingOpen);
  assert.equal(blockedOpen.ok, false);
  assert.equal(blockedOpen.code, CONTROL_CODES.NOT_OWNER);
  assert.equal(h.repo.getIdempotency('global-open-1'), null);

  const questionBefore = structuredClone(h.repo.getQuestion(seeded.questionId));
  const recordCount = h.repo.findRecords({}).length;
  const appraisalCount = h.repo.findAppraisals({}).length;
  const blockedAppraise = h.write.appraiseAndCommit({
    opKey: 'global-appraise-1',
    questionId: seeded.questionId,
    herWords: '暂停时不该写',
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: '暂停时不该写进库的 gist' },
  });
  assert.equal(blockedAppraise.code, CONTROL_CODES.NOT_OWNER);
  assert.equal(h.repo.findRecords({}).length, recordCount);
  assert.equal(h.repo.findAppraisals({}).length, appraisalCount);
  assert.deepEqual(h.repo.getQuestion(seeded.questionId), questionBefore);
  const blockedAnchor = h.write.recordAnchor({
    opKey: 'global-anchor-1',
    anchorKind: 'preference',
    gist: '暂停时不该写锚点',
    anchorSourceRef: 'owner-msg-paused',
    ownerConfirmed: true,
    reviewAt: REVIEW_AT,
  });
  assert.equal(blockedAnchor.code, CONTROL_CODES.NOT_OWNER);
  assert.equal(h.repo.getIdempotency('global-appraise-1'), null);

  // The control plane itself is not paused: list/get/why/pause still work.
  const listed = h.control.list(ownerReq());
  assert.equal(listed.ok, true);
  assert.equal(listed.globalPaused, true);
  assert.equal(listed.records.length, 1);
  assert.equal(h.control.get(ownerReq({ id: seeded.recordId })).ok, true);
  assert.equal(h.control.whyRemembered(ownerReq({ recordId: seeded.recordId })).ok, true);
  const pausedRecord = h.control.pauseRecord(ownerReq({ opKey: 'global-pause-record', recordId: seeded.recordId }));
  assert.equal(pausedRecord.ok, true);
  assert.equal(pausedRecord.record.paused, true);
  h.control.resumeRecord(ownerReq({ opKey: 'global-resume-record', recordId: seeded.recordId }));

  const globalAudits = h.repo.findAudits({ action: CONTROL_AUDIT.GLOBAL_PAUSED });
  assert.equal(globalAudits.length, 1);
  assert.equal(globalAudits[0].objectType, 'am_meta');
  assert.equal(globalAudits[0].objectId, GLOBAL_PAUSE_META_KEY);
  assert.equal(globalAudits[0].actor, 'owner');
  assert.match(globalAudits[0].afterHash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(globalAudits[0]).includes('主人先停一停'), false);

  const resumed = h.control.resumeGlobal(ownerReq({ opKey: 'global-resume-1' }));
  assert.equal(resumed.ok, true);
  assert.equal(resumed.paused, false);
  assert.equal(resumed.changed, true);
  assert.equal(h.repo.getMeta(GLOBAL_PAUSE_META_KEY), '0');
  assert.equal(h.control.isGloballyPaused(), false);

  // The blocked write attempt left no opKey placeholder: the same key now succeeds.
  const opened = h.write.openQuestion(pendingOpen);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.ok(h.recall.recall(ownerReq({ query: '渡鸦', topK: 5 })).hits.some((hit) => hit.record.id === seeded.recordId));

  const secondResume = h.control.resumeGlobal(ownerReq({ opKey: 'global-resume-2' }));
  assert.equal(secondResume.ok, true);
  assert.equal(secondResume.changed, false);
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.GLOBAL_RESUMED }).length, 1);
  const replayPause = h.control.pauseGlobal(ownerReq({ opKey: 'global-pause-1', reason: '主人先停一停' }));
  assert.equal(replayPause.replayed, true);
  assert.equal(h.control.isGloballyPaused(), false, 'a replay never re-applies the old state');
});

test('control: every mutation writes exactly one body-free audit row with hashes; listAudit filters', (t) => {
  const h = createHarness(t);
  const a = seedRecord(h, { key: 'audit-a' });
  const b = seedRecord(h, {
    key: 'audit-b',
    gist: BEE_GIST,
    questionWords: '蜜蜂怎么认路？',
    herWords: BEE_WORDS,
  });
  const safetyAnchor = h.write.recordAnchor({
    opKey: 'audit-safety-anchor',
    anchorKind: 'safety',
    gist: '楼梯第三级踏板松了，上楼别踩空',
    anchorSourceRef: 'owner-msg-audit-safety',
    ownerConfirmed: true,
    reviewAt: REVIEW_AT,
  });
  assert.equal(safetyAnchor.ok, true, JSON.stringify(safetyAnchor));
  const startAudits = h.repo.findAudits({}).length;

  h.control.pauseRecord(ownerReq({ opKey: 'audit-pause', recordId: a.recordId }));
  h.control.resumeRecord(ownerReq({ opKey: 'audit-resume', recordId: a.recordId }));
  h.control.pinRecord(ownerReq({ opKey: 'audit-pin', recordId: a.recordId }));
  h.control.unpinRecord(ownerReq({ opKey: 'audit-unpin', recordId: a.recordId }));
  const dnm = h.control.addDoNotMention(ownerReq({
    opKey: 'audit-dnm', scope: OWNER_DESK, target: { kind: 'term', ref: '渡鸦' },
  }));
  h.control.revokeDoNotMention(ownerReq({ opKey: 'audit-dnm-revoke', id: dnm.doNotMention.id }));
  h.control.pauseGlobal(ownerReq({ opKey: 'audit-global-pause' }));
  h.control.resumeGlobal(ownerReq({ opKey: 'audit-global-resume' }));
  h.control.retractRecord(ownerReq({ opKey: 'audit-retract', recordId: b.recordId }));
  h.control.deleteRecord(ownerReq({ opKey: 'audit-delete', recordId: a.recordId }));
  h.control.acknowledgeSafetyNotice(ownerReq({
    opKey: 'audit-safety-ack', noticeId: safetyAnchor.recordId,
  }));
  h.control.revokeSafetyNotice(ownerReq({
    opKey: 'audit-safety-revoke', noticeId: safetyAnchor.recordId,
  }));

  const newRows = h.repo.findAudits({}).slice(startAudits);
  assert.equal(newRows.length, 13);
  const controlActions = new Set(Object.values(CONTROL_AUDIT));
  for (const row of newRows) {
    assert.equal(controlActions.has(row.action), true, `unexpected audit action ${row.action}`);
    assert.equal(row.actor, 'owner');
    assert.equal(typeof row.policyVersion, 'string');
    assert.ok(row.policyVersion.length > 0);
    assert.ok(row.beforeHash === null || /^[0-9a-f]{64}$/.test(row.beforeHash));
    assert.ok(row.afterHash === null || /^[0-9a-f]{64}$/.test(row.afterHash));
    assert.ok(row.beforeHash !== null || row.afterHash !== null);
  }
  const serialized = JSON.stringify(newRows);
  for (const secret of ['渡鸦', '蜜蜂', RAVEN_WORDS, BEE_WORDS, '主人要求']) {
    assert.equal(serialized.includes(secret), false, `audit rows must not contain ${secret}`);
  }
  assert.deepEqual(
    new Set(newRows.map((row) => row.action)),
    new Set(Object.values(CONTROL_AUDIT)),
  );

  const all = h.control.listAudit(ownerReq({ limit: 500 }));
  assert.equal(all.ok, true);
  assert.ok(all.audits.length >= newRows.length);
  const onlyForgotten = h.control.listAudit(ownerReq({ action: CONTROL_AUDIT.RECORD_FORGOTTEN }));
  assert.equal(onlyForgotten.ok, true);
  assert.equal(onlyForgotten.audits.length, 2);
  assert.ok(onlyForgotten.audits.some((row) => row.objectId === a.recordId));
  assert.ok(onlyForgotten.audits.some((row) => row.objectId === safetyAnchor.recordId));
  assert.ok(h.control.listAudit(ownerReq({ objectId: a.recordId })).audits.length >= 2);
  assert.ok(h.control.listAudit(ownerReq({ objectType: 'am_meta' })).audits.length >= 2);
  assert.equal(h.control.listAudit({}).code, CONTROL_CODES.NOT_OWNER);
});

test('control: control writes are opKey-idempotent and a reused key with another payload is STALE', (t) => {
  const h = createHarness(t);
  const a = seedRecord(h, { key: 'idem-a' });
  const b = seedRecord(h, {
    key: 'idem-b',
    gist: BEE_GIST,
    questionWords: '蜜蜂怎么认路？',
    herWords: BEE_WORDS,
  });

  const first = h.control.pauseRecord(ownerReq({ opKey: 'idem-1', recordId: a.recordId }));
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);
  const replay = h.control.pauseRecord(ownerReq({ opKey: 'idem-1', recordId: a.recordId }));
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.recordId, a.recordId);
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_PAUSED }).length, 1);

  const stalePayload = h.control.pauseRecord(ownerReq({ opKey: 'idem-1', recordId: b.recordId }));
  assert.equal(stalePayload.ok, false);
  assert.equal(stalePayload.code, CONTROL_CODES.STALE);
  const staleMethod = h.control.resumeRecord(ownerReq({ opKey: 'idem-1', recordId: a.recordId }));
  assert.equal(staleMethod.ok, false);
  assert.equal(staleMethod.code, CONTROL_CODES.STALE);
  assert.equal(h.repo.getRecord(b.recordId).paused, false);
  assert.equal(h.repo.getRecord(a.recordId).paused, true);
  assert.equal(h.control.pauseRecord(ownerReq({ recordId: a.recordId })).code, CONTROL_CODES.INVALID);

  const dnmFirst = h.control.addDoNotMention(ownerReq({
    opKey: 'idem-dnm', scope: OWNER_DESK, target: { kind: 'term', ref: '渡鸦' },
  }));
  const dnmReplay = h.control.addDoNotMention(ownerReq({
    opKey: 'idem-dnm', scope: OWNER_DESK, target: { kind: 'term', ref: '渡鸦' },
  }));
  assert.equal(dnmReplay.ok, true);
  assert.equal(dnmReplay.replayed, true);
  assert.equal(dnmReplay.doNotMention.id, dnmFirst.doNotMention.id);
  assert.equal(h.repo.findDoNotMentions({}).length, 1);
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.DO_NOT_MENTION_ADDED }).length, 1);

  const delFirst = h.control.deleteRecord(ownerReq({ opKey: 'idem-del', recordId: b.recordId }));
  const delReplay = h.control.deleteRecord(ownerReq({ opKey: 'idem-del', recordId: b.recordId }));
  assert.equal(delFirst.ok, true);
  assert.equal(delReplay.replayed, true);
  assert.equal(delReplay.recordId, b.recordId);
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_FORGOTTEN }).length, 1);
  assert.equal(h.repo.findTouches({}).length, 0);
});

// ---------------------------------------------------------------------------
// Full provider wiring: handle.internal.control uses the same Session Gate and
// the persisted pause flag drives handle.recall / read / write.
// ---------------------------------------------------------------------------

const WIRED_SESSIONS = [
  { id: 'desk-1', channelId: OWNER_DESK },
  { id: 'group-1', channelId: 'group:g1' },
  { id: 'private-1', channelId: 'private:p1' },
  { id: 'session-1', channelId: 'session:s1' },
];

const SAMPLE_PROJECTION = {
  projectionVersion: 1,
  sessionId: 'desk-1',
  turnId: 'turn-1',
  generatedAt: NOW,
  sections: [],
  context: [],
};

async function createWiredHarness(t) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  let seq = 0;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => NOW,
    newId: (prefix) => `${prefix}_cw${++seq}`,
  });
  const service = await createFakeAssociativeMemoryService({
    loaded,
    ownerId: 'control-wiring-owner',
    sessions: WIRED_SESSIONS,
  });
  const unregister = service.registerProvider(provider);
  t.after(() => unregister());
  const handle = service.connect(PROVIDER_ID);
  const descriptor = service.descriptorFor(PROVIDER_ID);
  const request = descriptor.requestConnection({ enabled: true });
  assert.equal(service.confirmConnectionByOwner(request.requestId).ok, true);
  assert.equal(descriptor.isEnabled(), true);
  assert.equal(handle.bindSession('desk-1', {
    channelId: OWNER_DESK,
    projection: SAMPLE_PROJECTION,
  }).ok, true);
  return { db, repo, provider, service, handle, descriptor };
}

function seedWiredRecord(handle) {
  const scope = { sessionId: 'desk-1', context: { channelId: OWNER_DESK } };
  const opened = handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: 'cw-open',
      herWords: '渡鸦真的记得住人脸吗？',
      whyInteresting: '我想知道渡鸦能记多久',
      gap: { known: ['渡鸦会认人'], missing: '能记多久' },
      whyNow: '这一轮她自己问起',
    },
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const appraised = handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: {
      opKey: 'cw-appraise',
      questionId: opened.questionId,
      herWords: RAVEN_WORDS,
      curious: true,
      decision: 'commit',
      candidate: { kind: 'semantic', gist: RAVEN_GIST },
    },
  });
  assert.equal(appraised.ok, true, JSON.stringify(appraised));
  return appraised.recordId;
}

contractTest('control + provider: handle.internal.control is Session-Gate gated and drives handle recall/read/write', async (t) => {
  const { repo, handle } = await createWiredHarness(t);
  const scope = { sessionId: 'desk-1', context: { channelId: OWNER_DESK } };
  const recordId = seedWiredRecord(handle);
  const control = handle.internal.control;
  assert.ok(control, 'the provider must expose the gated control service on handle.internal');
  assert.equal(typeof control.list, 'function');

  const all = control.list(scope);
  assert.equal(all.ok, true);
  assert.ok(all.records.some((row) => row.id === recordId));

  // Session Gate gating: non-owner channel / released session are rejected.
  assert.equal(control.list({ sessionId: 'group-1', context: { channelId: 'group:g1' } }).code, CONTROL_CODES.NOT_OWNER);
  assert.equal(control.list({ sessionId: 'group-1', context: { channelId: OWNER_DESK } }).code, CONTROL_CODES.NOT_OWNER);
  handle.releaseSession('desk-1');
  assert.equal(control.list(scope).code, CONTROL_CODES.NOT_OWNER);
  assert.equal(control.pauseGlobal({ ...scope, opKey: 'cw-global-denied' }).code, CONTROL_CODES.NOT_OWNER);
  assert.equal(repo.getMeta(GLOBAL_PAUSE_META_KEY), null);
  assert.equal(handle.bindSession('desk-1', { channelId: OWNER_DESK }).ok, true);

  // Single-record pause → handle.recall / read skip it; resume → it returns.
  let result = control.pauseRecord({ ...scope, opKey: 'cw-pause-record', recordId });
  assert.equal(result.ok, true);
  let recalled = await handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.equal(recalled.hits.length, 0);
  assert.equal(recalled.files.length, 0);
  assert.equal(handle.read({ ...scope, id: recordId }), null);
  assert.equal(repo.getRecord(recordId).paused, true);
  result = control.resumeRecord({ ...scope, opKey: 'cw-resume-record', recordId });
  assert.equal(result.ok, true);
  recalled = await handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.ok(recalled.hits.some((hit) => hit.record.id === recordId));
  assert.ok(handle.read({ ...scope, id: recordId }));

  // DoNotMention through the control plane reaches handle.recall / read.
  const dnm = control.addDoNotMention({
    ...scope,
    opKey: 'cw-dnm',
    scope: OWNER_DESK,
    target: { kind: 'record', ref: recordId },
  });
  assert.equal(dnm.ok, true);
  recalled = await handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.equal(recalled.hits.length, 0);
  assert.equal(handle.read({ ...scope, id: recordId }), null);
  control.revokeDoNotMention({ ...scope, opKey: 'cw-dnm-revoke', id: dnm.doNotMention.id });
  recalled = await handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.ok(recalled.hits.length >= 1);

  // Global pause blocks automatic recall/read/write; the control plane still works.
  const pausedAll = control.pauseAll({ ...scope, opKey: 'cw-global-pause' });
  assert.equal(pausedAll.ok, true);
  assert.equal(repo.getMeta(GLOBAL_PAUSE_META_KEY), '1');
  recalled = await handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.equal(recalled.ok, false);
  assert.deepEqual(recalled.hits, []);
  assert.deepEqual(recalled.files, []);
  assert.deepEqual(recalled.errors, ['NOT_OWNER']);
  assert.equal(handle.read({ ...scope, id: recordId }), null);

  const blockedWrite = handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: 'cw-global-open',
      herWords: '暂停时不该开新问题',
      whyInteresting: '暂停测试',
      gap: { missing: '暂停时的新缺口' },
      whyNow: '这一轮她自己问起',
    },
  });
  assert.equal(blockedWrite.ok, false);
  assert.equal(blockedWrite.code, CONTROL_CODES.NOT_OWNER);
  assert.equal(repo.getIdempotency('cw-global-open'), null);
  assert.equal(control.list(scope).ok, true);
  assert.equal(control.whyRemembered({ ...scope, recordId }).ok, true);

  const resumedAll = control.resumeAll({ ...scope, opKey: 'cw-global-resume' });
  assert.equal(resumedAll.ok, true);
  recalled = await handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.ok(recalled.hits.some((hit) => hit.record.id === recordId));

  // Delete → tombstone, handle.read null, handle.recall empty, audit present.
  const deleted = control.delete({ ...scope, opKey: 'cw-delete', recordId });
  assert.equal(deleted.ok, true);
  assert.equal(handle.read({ ...scope, id: recordId }), null);
  recalled = await handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.equal(recalled.hits.length, 0);
  assert.equal(repo.getRecord(recordId).state, 'forgotten');
  assert.ok(repo.getTombstone(recordId));
  assert.equal(repo.findAudits({ action: CONTROL_AUDIT.RECORD_FORGOTTEN }).length, 1);
  assert.equal(control.list(scope).records.length, 0);
});
