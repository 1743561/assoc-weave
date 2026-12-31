import test from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { createAssociativeMemoryProvider, PROVIDER_ID } from '../src/provider/associative-memory-provider.mjs';
import { createFakeAssociativeMemoryService } from '../src/contract/fake-associative-memory-service.mjs';
import { loadAssociativeMemoryContract } from '../src/contract/fish-contract-loader.mjs';
import { GLOBAL_PAUSE_META_KEY } from '../src/services/control-flags.mjs';
import {
  SETTINGS_AUDIT,
  SETTINGS_VIEW_SCHEMA,
} from '../src/services/settings-service.mjs';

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

const T0 = '2026-12-27T04:00:00.000Z';
const T1 = '2026-12-28T04:00:00.000Z';
const T2 = '2026-12-29T04:00:00.000Z';
const T3 = '2027-01-05T04:00:00.000Z';
const T4 = '2027-01-06T04:00:00.000Z';
const T5 = '2027-01-02T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const OWNER = { sessionId: 'desk-1', context: { channelId: OWNER_DESK } };
const GROUP = { sessionId: 'group-1', context: { channelId: 'group:g1' } };
const DATA_PATH = 'C:/associative-memory/settings-test.sqlite';

const SESSIONS = [
  { id: 'desk-1', channelId: OWNER_DESK },
  { id: 'group-1', channelId: 'group:g1' },
  { id: 'private-1', channelId: 'private:p1' },
  { id: 'session-1', channelId: 'session:s1' },
];

function owner(extra = {}) {
  return { ...OWNER, ...extra };
}

let seedCounter = 0;
function keyOf(prefix) {
  seedCounter += 1;
  return `${prefix}-${seedCounter}`;
}

function rawRecord(overrides = {}) {
  return {
    id: overrides.id ?? `raw_${++seedCounter}`,
    kind: 'semantic',
    entry: 'curiosity',
    domain: 'world',
    gist: '猫头鹰会记住饲养员的脸',
    herWords: '猫头鹰的普通原文',
    confidence: 0.5,
    importance: 0.5,
    storageStrength: 0.5,
    retrievalStrength: 1.0,
    state: 'provisional',
    validFrom: T0,
    scope: OWNER_DESK,
    curiosityState: 'fresh',
    lastTouchedAt: T0,
    touchCount: 0,
    touchKinds: [],
    sensitivity: 'none',
    policyVersion: 'test',
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

async function createHarness(t, options = {}) {
  const clock = { now: options.now ?? T0 };
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => clock.now });
  t.after(() => repo.close());
  let seq = 0;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => clock.now,
    newId: (prefix) => `${prefix}_sx${++seq}`,
    dataPath: options.dataPath === undefined ? DATA_PATH : options.dataPath,
  });
  const service = await createFakeAssociativeMemoryService({
    loaded,
    ownerId: 'settings-owner',
    sessions: SESSIONS,
    paused: options.paused === true,
  });
  const unregister = service.registerProvider(provider);
  t.after(() => unregister());
  const handle = service.connect(PROVIDER_ID);
  const descriptor = service.descriptorFor(PROVIDER_ID);
  const requested = descriptor.requestConnection({ enabled: true });
  assert.equal(service.confirmConnectionByOwner(requested.requestId).ok, true);
  assert.equal(descriptor.isEnabled(), true);
  assert.equal(handle.bindSession('desk-1', { channelId: OWNER_DESK }).ok, true);
  const settings = handle.internal.settings;
  assert.ok(settings, 'provider must expose handle.internal.settings');
  return { db, repo, provider, service, handle, descriptor, settings, clock };
}

function seedCuriosity(h, options = {}) {
  const key = options.key ?? keyOf('seed');
  const gist = options.gist ?? '猫头鹰能认出饲养员的脸';
  const herWords = options.herWords ?? '猫头鹰原来能认人';
  const opened = h.handle.write({
    ...OWNER,
    action: 'open_question',
    request: {
      opKey: `${key}-open`,
      herWords: options.questionWords ?? `猫头鹰怎么认人？${key}`,
      whyInteresting: '我想知道猫头鹰能记多久',
      gap: { known: ['猫头鹰会认人'], missing: `能记多久 ${key}` },
      whyNow: '这一轮她自己问起',
    },
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const appraised = h.handle.write({
    ...OWNER,
    action: 'appraise_and_commit',
    request: {
      opKey: `${key}-appraise`,
      questionId: opened.questionId,
      herWords,
      curious: true,
      decision: 'commit',
      candidate: { kind: 'semantic', gist },
    },
  });
  assert.equal(appraised.ok, true, JSON.stringify(appraised));
  return {
    recordId: appraised.recordId,
    questionId: opened.questionId,
    appraisalId: appraised.appraisalId,
  };
}

function seedAnchor(h, options = {}) {
  const key = options.key ?? keyOf('anchor');
  const result = h.handle.write({
    ...OWNER,
    action: 'record_anchor',
    request: {
      opKey: `${key}-anchor`,
      anchorKind: options.anchorKind ?? 'preference',
      gist: options.gist ?? '别用太多术语',
      anchorSourceRef: options.anchorSourceRef ?? `owner-msg-${key}`,
      ownerConfirmed: true,
      reviewAt: options.reviewAt ?? T1,
      ...(options.sensitivity === undefined ? {} : { sensitivity: options.sensitivity }),
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.recordId;
}

// ---------------------------------------------------------------------------

contractTest('settings: owner view-model exposes connection/data path/shared limitation/counts and is JSON-serialisable', async (t) => {
  const h = await createHarness(t, { dataPath: DATA_PATH });
  const record = seedCuriosity(h, { key: 'view-curiosity' });
  const anchorId = seedAnchor(h, { key: 'view-anchor', reviewAt: T1 });

  const view = h.settings.getViewModel(owner());
  assert.equal(view.ok, true);
  assert.equal(view.schema, SETTINGS_VIEW_SCHEMA);
  assert.equal(typeof view.generatedAt, 'string');
  assert.equal(view.connection.connected, true);
  assert.equal(view.connection.enabled, true);
  assert.equal(view.connection.paused, false);
  assert.equal(view.connection.globallyPaused, false);
  assert.equal(view.connection.automaticEnabled, true);
  assert.equal(view.connection.ownerId, 'settings-owner');
  assert.equal(view.connection.channel, OWNER_DESK);
  assert.equal(view.connection.bound, true);
  assert.equal(view.data.path, DATA_PATH);
  assert.equal(view.data.pathKnown, true);
  assert.equal(view.data.storage, 'sqlite');
  assert.equal(view.data.schemaVersion, '1');
  assert.equal(typeof view.data.policyVersion, 'string');
  assert.equal(view.data.providerId, PROVIDER_ID);

  assert.equal(view.shared.sharedAccessEnabled, false);
  assert.equal(view.shared.accessEnabled, false);
  assert.equal(view.shared.ownerDeskOnly, true);
  assert.equal(view.shared.sharedKnown, false);
  assert.equal(view.shared.hasReader, false);
  assert.equal(view.shared.mode, 'owner-desk-only-fallback');
  assert.match(view.shared.limitation, /owner:desk/);
  assert.equal(view.shared.limitation.includes('sharedAccessEnabled 恒为 false'), true);

  assert.equal(view.counts.records, 2);
  assert.equal(view.counts.paused, 0);
  assert.equal(view.counts.anchors, 1);
  assert.equal(view.counts.anchorReviewDue, 0);
  assert.equal(view.counts.doNotMentionActive, 0);
  assert.equal(view.counts.pendingSensitiveCards, 0);
  assert.ok(view.counts.audits > 0);

  assert.equal(view.memory.count, 2);
  assert.equal(view.memory.total, 2);
  assert.deepEqual(
    view.memory.records.map((row) => row.id).sort(),
    [anchorId, record.recordId].sort(),
  );
  assert.equal(view.anchorReview.dueCount, 0);
  assert.equal(view.anchorReview.upcomingCount, 1);
  assert.equal(view.anchorReview.items.length, 1);
  assert.equal(view.anchorReview.items[0].recordId, anchorId);
  assert.equal(view.anchorReview.items[0].due, false);
  assert.equal(view.anchorReview.items[0].reviewAt, T1);
  assert.equal(view.anchorReview.items[0].anchorKind, 'preference');
  assert.equal(view.anchorReview.items[0].anchorSourceRef.startsWith('owner-msg-'), true);

  assert.equal(view.doNotMention.total, 0);
  assert.equal(view.audit.total, view.audit.summary.total);
  assert.ok(Array.isArray(view.audit.audits));
  assert.equal(view.export.available, true);
  assert.equal(view.export.defaultRedacted, true);
  assert.equal(view.export.format, 'associative-memory-export.v1');
  assert.equal(view.disconnect.supported, true);
  assert.equal(view.disconnect.requiresOwnerConfirmation, true);
  assert.ok(view.capabilities.includes('anchorReview.review'));
  assert.ok(view.capabilities.includes('audit.list'));
  assert.ok(view.capabilities.includes('export'));
  assert.ok(view.capabilities.includes('disconnect'));
  assert.ok(view.navigation.some((item) => item.id === 'anchorReview'));
  assert.ok(view.limitations.some((line) => line.includes('不能经设置面伪造')));

  // The view-model is plain JSON data and survives a round-trip.
  const parsed = JSON.parse(JSON.stringify(view));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.connection.connected, true);
  assert.equal(parsed.memory.records.length, 2);
  assert.deepEqual(parsed.shared, view.shared);

  // Read-only: 50 view-model calls change nothing (records, audits, touches, meta).
  const recordsBefore = structuredClone(h.repo.findRecords({}));
  const auditsBefore = h.repo.findAudits({}).length;
  const metaBefore = h.repo.listMeta();
  const touchBefore = h.repo.findTouches({}).length;
  for (let index = 0; index < 50; index += 1) {
    assert.equal(h.settings.getViewModel(owner()).ok, true);
  }
  assert.deepEqual(h.repo.findRecords({}), recordsBefore);
  assert.equal(h.repo.findAudits({}).length, auditsBefore);
  assert.deepEqual(h.repo.listMeta(), metaBefore);
  assert.equal(h.repo.findTouches({}).length, touchBefore);

  // getOverview / connectionStatus are the lightweight read views.
  const overview = h.settings.getOverview(owner());
  assert.equal(overview.ok, true);
  assert.equal(overview.connection.connected, true);
  assert.equal(overview.counts.records, 2);
  assert.equal(overview.shared.sharedKnown, false);
  const status = h.settings.connectionStatus(owner());
  assert.equal(status.ok, true);
  assert.equal(status.connection.connected, true);
  assert.equal(status.data.path, DATA_PATH);
  assert.equal(status.globalPaused, false);
});

contractTest('settings: non-owner / released / descriptor-paused calls are NOT_OWNER and disclose nothing', async (t) => {
  const h = await createHarness(t);
  const record = seedCuriosity(h, { key: 'guard' });
  const recordsBefore = structuredClone(h.repo.findRecords({}));
  const auditsBefore = h.repo.findAudits({}).length;
  const metaBefore = h.repo.listMeta();

  const deniedCalls = [
    h.settings.getViewModel(GROUP),
    h.settings.getViewModel({}),
    h.settings.getOverview(GROUP),
    h.settings.connectionStatus(GROUP),
    h.settings.list(GROUP),
    h.settings.get(GROUP),
    h.settings.whyRemembered(GROUP),
    h.settings.listDoNotMentions(GROUP),
    h.settings.listAudit(GROUP),
    h.settings.anchorReviewQueue(GROUP),
    h.settings.reviewAnchor({ ...GROUP, opKey: 'guard-review', recordId: record.recordId, decision: 'retract' }),
    h.settings.pauseRecord({ ...GROUP, opKey: 'guard-pause', recordId: record.recordId }),
    h.settings.resumeRecord({ ...GROUP, opKey: 'guard-resume', recordId: record.recordId }),
    h.settings.deleteRecord({ ...GROUP, opKey: 'guard-delete', recordId: record.recordId }),
    h.settings.retractRecord({ ...GROUP, opKey: 'guard-retract', recordId: record.recordId }),
    h.settings.addDoNotMention({
      ...GROUP, opKey: 'guard-dnm', scope: OWNER_DESK, target: { kind: 'term', ref: '猫头鹰' },
    }),
    h.settings.revokeDoNotMention({ ...GROUP, opKey: 'guard-dnm-revoke', id: 'x' }),
    h.settings.pauseGlobal({ ...GROUP, opKey: 'guard-global-pause' }),
    h.settings.resumeGlobal({ ...GROUP, opKey: 'guard-global-resume' }),
    h.settings.exportData(GROUP),
    h.settings.exportJson(GROUP),
    h.settings.requestDisconnect({ ...GROUP, opKey: 'guard-disconnect' }),
  ];
  for (const result of deniedCalls) {
    assert.equal(result.ok, false);
    assert.equal(result.code, 'NOT_OWNER');
  }
  assert.equal(deniedCalls[0].connection, undefined);
  assert.equal(deniedCalls[0].memory, undefined);
  assert.deepEqual(deniedCalls[4].records, []);
  assert.deepEqual(deniedCalls[8].audits, []);
  assert.deepEqual(deniedCalls[9].items, []);
  assert.deepEqual(deniedCalls[19].records, []);

  // No store state changed: no record/audit/meta/idempotency/DNM/tombstone.
  assert.deepEqual(h.repo.findRecords({}), recordsBefore);
  assert.equal(h.repo.findAudits({}).length, auditsBefore);
  assert.deepEqual(h.repo.listMeta(), metaBefore);
  assert.equal(h.repo.findDoNotMentions({}).length, 0);
  assert.equal(h.repo.getTombstone(record.recordId), null);
  assert.equal(h.repo.getIdempotency('guard-pause'), null);
  assert.equal(h.repo.getIdempotency('guard-disconnect'), null);
  assert.equal(h.repo.getIdempotency('guard-review'), null);

  // Missing or unknown session is rejected: the ledger (Session Gate) is the authority.
  assert.equal(h.settings.getViewModel({ context: { channelId: OWNER_DESK } }).code, 'NOT_OWNER');
  assert.equal(
    h.settings.getViewModel({ sessionId: 'not-in-ledger', context: { channelId: OWNER_DESK } }).code,
    'NOT_OWNER',
  );
  // context.channelId is optional once the ledger has bound the session (M1-03 gate rule).
  assert.equal(h.settings.getViewModel({ sessionId: 'desk-1' }).ok, true);

  // Released session: gate.authorize is not-bound → everything fails closed.
  h.handle.releaseSession('desk-1');
  assert.equal(h.settings.getViewModel(owner()).code, 'NOT_OWNER');
  assert.equal(h.settings.list(owner()).code, 'NOT_OWNER');
  assert.equal(h.settings.listAudit(owner()).code, 'NOT_OWNER');
  assert.equal(h.settings.anchorReviewQueue(owner()).code, 'NOT_OWNER');
  assert.equal(h.settings.exportData(owner()).code, 'NOT_OWNER');
  assert.equal(h.settings.requestDisconnect({ ...owner(), opKey: 'released-disconnect' }).code, 'NOT_OWNER');
  assert.equal(h.handle.bindSession('desk-1', { channelId: OWNER_DESK }).ok, true);

  // descriptor.isPaused(): gate deny → settings deny; unpause → allowed again.
  h.service.setPaused(true);
  assert.equal(h.settings.getViewModel(owner()).code, 'NOT_OWNER');
  assert.equal(h.settings.list(owner()).code, 'NOT_OWNER');
  h.service.setPaused(false);
  assert.equal(h.settings.getViewModel(owner()).ok, true);

  assert.deepEqual(h.repo.findRecords({}), recordsBefore);
  assert.equal(h.repo.findAudits({}).length, auditsBefore);
});

contractTest('settings: owner can pause/resume/delete/retract/why and manage DoNotMention through the service', async (t) => {
  const h = await createHarness(t);
  const a = seedCuriosity(h, {
    key: 'delegate-a',
    gist: '猫头鹰能认出饲养员的脸',
    questionWords: '猫头鹰怎么认人？delegate-a',
    herWords: '猫头鹰原来能认人',
  });
  const b = seedCuriosity(h, {
    key: 'delegate-b',
    gist: '蜜蜂能认路，还会跳八字舞',
    questionWords: '蜜蜂怎么认路？delegate-b',
    herWords: '蜜蜂会跳八字舞',
  });

  const listed = h.settings.list(owner());
  assert.equal(listed.ok, true);
  assert.equal(listed.records.length, 2);
  const found = h.settings.search(owner({ query: '猫头鹰' }));
  assert.equal(found.ok, true);
  assert.deepEqual(found.records.map((row) => row.id), [a.recordId]);

  // pause → auto recall/read skip it; resume brings it back
  const paused = h.settings.pauseRecord(owner({ opKey: 'delegate-pause', recordId: a.recordId }));
  assert.equal(paused.ok, true);
  assert.equal(paused.record.paused, true);
  let recalled = await h.handle.recall({ ...OWNER, query: '猫头鹰', topK: 5 });
  assert.equal(recalled.hits.length, 0);
  assert.equal(h.handle.read({ ...OWNER, id: a.recordId }), null);
  const afterPauseView = h.settings.getViewModel(owner());
  assert.equal(afterPauseView.counts.paused, 1);
  assert.equal(afterPauseView.memory.records.find((row) => row.id === a.recordId).paused, true);
  const resumed = h.settings.resumeRecord(owner({ opKey: 'delegate-resume', recordId: a.recordId }));
  assert.equal(resumed.ok, true);
  assert.equal(resumed.record.paused, false);
  recalled = await h.handle.recall({ ...OWNER, query: '猫头鹰', topK: 5 });
  assert.ok(recalled.hits.some((hit) => hit.record.id === a.recordId));

  // why remembered still returns the provenance chain
  const why = h.settings.whyRemembered(owner({ recordId: a.recordId }));
  assert.equal(why.ok, true);
  assert.equal(why.question.id, a.questionId);
  assert.ok(why.appraisal);
  assert.equal(why.appraisal.recordId, a.recordId);

  // DoNotMention add → filter; revoke → visible again
  const dnm = h.settings.addDoNotMention(owner({
    opKey: 'delegate-dnm',
    scope: OWNER_DESK,
    target: { kind: 'term', ref: '猫头鹰' },
    source: 'owner',
  }));
  assert.equal(dnm.ok, true);
  assert.equal(dnm.doNotMention.state, 'active');
  assert.equal(h.settings.listDoNotMentions(owner()).doNotMentions.length, 1);
  recalled = await h.handle.recall({ ...OWNER, query: '猫头鹰', topK: 5 });
  assert.equal(recalled.hits.length, 0);
  assert.equal(h.handle.read({ ...OWNER, id: a.recordId }), null);
  const revoked = h.settings.revokeDoNotMention(owner({ opKey: 'delegate-dnm-revoke', id: dnm.doNotMention.id }));
  assert.equal(revoked.ok, true);
  assert.equal(revoked.doNotMention.state, 'revoked');
  recalled = await h.handle.recall({ ...OWNER, query: '猫头鹰', topK: 5 });
  assert.ok(recalled.hits.some((hit) => hit.record.id === a.recordId));

  const retracted = h.settings.retractRecord(owner({ opKey: 'delegate-retract', recordId: b.recordId }));
  assert.equal(retracted.ok, true);
  assert.equal(h.repo.getRecord(b.recordId).state, 'retracted');
  assert.equal(h.handle.read({ ...OWNER, id: b.recordId }), null);

  const deleted = h.settings.deleteRecord(owner({
    opKey: 'delegate-delete',
    recordId: a.recordId,
    reason: 'owner request',
  }));
  assert.equal(deleted.ok, true);
  assert.equal(deleted.state, 'forgotten');
  assert.equal(deleted.deletion_residual, 0);
  assert.ok(h.repo.getTombstone(a.recordId));
  assert.equal(h.settings.get(owner({ id: a.recordId })).code, 'INVALID');
  assert.equal(h.settings.whyRemembered(owner({ recordId: a.recordId })).code, 'INVALID');
  const remaining = h.settings.list(owner());
  assert.equal(remaining.records.length, 1);
  assert.equal(remaining.records[0].id, b.recordId, 'only the still-listed retracted record remains');
  assert.equal(h.settings.list(owner({ query: '猫头鹰' })).records.length, 0);
  assert.equal(h.handle.read({ ...OWNER, id: a.recordId }), null);
  assert.equal(h.repo.findTouches({}).length, 0);
});

contractTest('settings: global pause is visible, blocks automatic recall/write, but the settings view stays usable', async (t) => {
  const h = await createHarness(t);
  const record = seedCuriosity(h, { key: 'global-settings' });

  const paused = h.settings.pauseGlobal(owner({ opKey: 'settings-global-pause' }));
  assert.equal(paused.ok, true);
  assert.equal(paused.paused, true);
  assert.equal(h.repo.getMeta(GLOBAL_PAUSE_META_KEY), '1');

  const view = h.settings.getViewModel(owner());
  assert.equal(view.ok, true);
  assert.equal(view.connection.globallyPaused, true);
  assert.equal(view.connection.connected, true);
  assert.equal(view.connection.automaticEnabled, false);
  assert.equal(view.counts.records, 1);

  const recalled = await h.handle.recall({ ...OWNER, query: '猫头鹰', topK: 5 });
  assert.equal(recalled.ok, false);
  assert.deepEqual(recalled.hits, []);
  assert.deepEqual(recalled.files, []);
  assert.deepEqual(recalled.errors, ['NOT_OWNER']);
  assert.equal(h.handle.read({ ...OWNER, id: record.recordId }), null);
  const blockedWrite = h.handle.write({
    ...OWNER,
    action: 'open_question',
    request: {
      opKey: 'settings-global-open',
      herWords: '暂停时不该开新问题',
      whyInteresting: '暂停测试',
      gap: { missing: '暂停时的新缺口' },
      whyNow: '这一轮她自己问起',
    },
  });
  assert.equal(blockedWrite.ok, false);
  assert.equal(blockedWrite.code, 'NOT_OWNER');

  // Control-plane settings methods remain available while globally paused.
  assert.equal(h.settings.list(owner()).ok, true);
  assert.equal(h.settings.listAudit(owner({ action: 'global_paused' })).total, 1);
  assert.equal(h.settings.anchorReviewQueue(owner()).ok, true);
  const exported = h.settings.exportData(owner());
  assert.equal(exported.ok, true);
  assert.equal(exported.records.length, 1);

  const resumed = h.settings.resumeGlobal(owner({ opKey: 'settings-global-resume' }));
  assert.equal(resumed.ok, true);
  assert.equal(h.repo.getMeta(GLOBAL_PAUSE_META_KEY), '0');
  assert.equal(h.settings.getViewModel(owner()).connection.globallyPaused, false);
  const recalledAgain = await h.handle.recall({ ...OWNER, query: '猫头鹰', topK: 5 });
  assert.ok(recalledAgain.hits.some((hit) => hit.record.id === record.recordId));
});

contractTest('settings: anchor reviewAt queue is read-only; due anchors can be renewed (leaves queue, audited) or retracted', async (t) => {
  const h = await createHarness(t);
  const anchorId = seedAnchor(h, { key: 'review-anchor', reviewAt: T1 });
  const nonAnchor = seedCuriosity(h, { key: 'review-non-anchor' });

  let queue = h.settings.anchorReviewQueue(owner());
  assert.equal(queue.ok, true);
  assert.equal(queue.dueCount, 0);
  assert.equal(queue.upcomingCount, 1);
  assert.equal(queue.items.length, 0);
  const all = h.settings.anchorReviewQueue(owner({ includeUpcoming: true }));
  assert.equal(all.items.length, 1);
  assert.equal(all.items[0].recordId, anchorId);
  assert.equal(all.items[0].due, false);
  assert.equal(all.items[0].reviewAt, T1);
  assert.equal(all.items[0].anchorKind, 'preference');
  assert.equal(all.items.some((item) => item.recordId === nonAnchor.recordId), false);

  const before = structuredClone(h.repo.getRecord(anchorId));
  const auditCountBefore = h.repo.findAudits({}).length;

  // Advance past reviewAt: it enters the due queue but is NOT auto-changed.
  h.clock.now = T2;
  queue = h.settings.anchorReviewQueue(owner());
  assert.equal(queue.ok, true);
  assert.equal(queue.dueCount, 1);
  assert.equal(queue.items.length, 1);
  assert.equal(queue.items[0].recordId, anchorId);
  assert.equal(queue.items[0].due, true);
  assert.equal(queue.items[0].reviewAtValid, true);
  assert.ok(queue.items[0].overdueMs > 0);
  const view = h.settings.getViewModel(owner());
  assert.equal(view.anchorReview.dueCount, 1);
  assert.ok(view.anchorReview.items.some((item) => item.recordId === anchorId && item.due === true));
  assert.deepEqual(h.repo.getRecord(anchorId), before, 'queue listing never mutates the anchor');
  assert.equal(h.repo.findAudits({}).length, auditCountBefore);
  assert.equal(h.repo.findTouches({}).length, 0);

  // invalid renewals (past/equal reviewAt, non-anchor) are INVALID and change nothing.
  assert.equal(
    h.settings.reviewAnchor(owner({
      opKey: 'review-bad-past', recordId: anchorId, decision: 'renew', reviewAt: T2,
    })).code,
    'INVALID',
  );
  assert.equal(
    h.settings.reviewAnchor(owner({
      opKey: 'review-bad-nonanchor', recordId: nonAnchor.recordId, decision: 'renew', reviewAt: T3,
    })).code,
    'INVALID',
  );
  assert.equal(h.repo.getRecord(anchorId).reviewAt, before.reviewAt);

  // renew: only reviewAt/updatedAt changes (plus an audit); it leaves the due queue.
  const renewed = h.settings.reviewAnchor(owner({
    opKey: 'review-renew',
    recordId: anchorId,
    decision: 'renew',
    reviewAt: T3,
  }));
  assert.equal(renewed.ok, true);
  assert.equal(renewed.decision, 'renew');
  assert.equal(renewed.changed, true);
  assert.equal(renewed.reviewAt, T3);
  assert.equal(renewed.record.reviewAt, T3);
  const afterRenew = h.repo.getRecord(anchorId);
  for (const field of [
    'state', 'confidence', 'curiosityState', 'lastTouchedAt', 'touchCount', 'touchKinds',
    'gist', 'anchorKind', 'anchorSourceRef', 'ownerConfirmed', 'paused',
  ]) {
    assert.deepEqual(afterRenew[field], before[field], `renew must not change ${field}`);
  }
  assert.equal(h.repo.findTouches({}).length, 0);
  assert.equal(h.settings.anchorReviewQueue(owner()).dueCount, 0);
  assert.equal(h.settings.anchorReviewQueue(owner()).upcomingCount, 1);
  const reviewAudits = h.repo.findAudits({ action: SETTINGS_AUDIT.ANCHOR_REVIEWED });
  assert.equal(reviewAudits.length, 1);
  assert.equal(reviewAudits[0].actor, 'owner');
  assert.equal(reviewAudits[0].objectType, 'am_record');
  assert.equal(reviewAudits[0].objectId, anchorId);
  assert.match(reviewAudits[0].beforeHash, /^[0-9a-f]{64}$/);
  assert.match(reviewAudits[0].afterHash, /^[0-9a-f]{64}$/);
  assert.equal(reviewAudits[0].note.includes('decision=renew'), true);
  assert.equal(JSON.stringify(reviewAudits[0]).includes('别用太多术语'), false);

  // Same opKey + same payload replays without another audit.
  const replay = h.settings.reviewAnchor(owner({
    opKey: 'review-renew', recordId: anchorId, decision: 'renew', reviewAt: T3,
  }));
  assert.equal(replay.replayed, true);
  assert.equal(h.repo.findAudits({ action: SETTINGS_AUDIT.ANCHOR_REVIEWED }).length, 1);

  // Extra fields cannot forge curious/touch/confidence: they are ignored.
  const beforeForge = h.repo.getRecord(anchorId);
  const forged = h.settings.reviewAnchor(owner({
    opKey: 'review-forge',
    recordId: anchorId,
    decision: 'renew',
    reviewAt: T4,
    curious: true,
    touchCount: 999,
    lastTouchedAt: '2000-01-01T00:00:00.000Z',
    confidenceAfter: 1,
    curiosityState: 'dormant',
  }));
  assert.equal(forged.ok, true);
  const afterForge = h.repo.getRecord(anchorId);
  assert.equal(afterForge.reviewAt, T4);
  for (const field of ['touchCount', 'lastTouchedAt', 'confidence', 'curiosityState', 'state']) {
    assert.deepEqual(afterForge[field], beforeForge[field], `review must not forge ${field}`);
  }
  assert.equal(typeof h.settings.curiosity_touch, 'undefined');
  assert.equal(typeof h.settings.recordTouch, 'undefined');
  assert.equal(h.repo.findTouches({}).length, 0);

  // A second due anchor can be retracted through the review decision.
  const secondId = seedAnchor(h, { key: 'review-anchor-two', reviewAt: '2027-01-01T04:00:00.000Z' });
  h.clock.now = T5;
  assert.equal(h.settings.anchorReviewQueue(owner()).dueCount, 1);
  const retracted = h.settings.reviewAnchor(owner({
    opKey: 'review-retract', recordId: secondId, decision: 'retract',
  }));
  assert.equal(retracted.ok, true);
  assert.equal(h.repo.getRecord(secondId).state, 'retracted');
  assert.equal(h.repo.getTombstone(secondId), null);
  assert.equal(h.settings.anchorReviewQueue(owner()).dueCount, 0);
  assert.equal(h.repo.findAudits({ action: 'record_retracted' }).length, 1);
});

contractTest('settings: audit view filters by action/actor/object/time/query, paginates newest-first and stays body-free', async (t) => {
  const h = await createHarness(t);
  const record = seedCuriosity(h, { key: 'audit-view' });
  assert.equal(h.settings.pauseRecord(owner({ opKey: 'audit-pause', recordId: record.recordId })).ok, true);
  assert.equal(h.settings.resumeRecord(owner({ opKey: 'audit-resume', recordId: record.recordId })).ok, true);
  assert.equal(h.settings.pauseGlobal(owner({ opKey: 'audit-global-pause' })).ok, true);
  assert.equal(h.settings.resumeGlobal(owner({ opKey: 'audit-global-resume' })).ok, true);
  const dnm = h.settings.addDoNotMention(owner({
    opKey: 'audit-dnm', scope: OWNER_DESK, target: { kind: 'term', ref: '猫头鹰' },
  }));
  assert.equal(h.settings.revokeDoNotMention(owner({ opKey: 'audit-dnm-revoke', id: dnm.doNotMention.id })).ok, true);

  const all = h.settings.listAudit(owner({ limit: 1000 }));
  assert.equal(all.ok, true);
  assert.ok(all.total >= 8);
  assert.equal(all.count, all.audits.length);
  assert.equal(all.total, all.audits.length);
  assert.equal(all.descending, true);
  for (let index = 1; index < all.audits.length; index += 1) {
    assert.ok(all.audits[index - 1].at >= all.audits[index].at, 'newest first');
  }
  assert.equal(all.summary.byAction.record_paused, 1);
  assert.equal(all.summary.byAction.record_resumed, 1);
  assert.equal(all.summary.byAction.global_paused, 1);
  assert.equal(all.summary.byObjectType.am_record >= 2, true);

  const paused = h.settings.auditView(owner({ action: 'record_paused' }));
  assert.equal(paused.ok, true);
  assert.equal(paused.total, 1);
  assert.equal(paused.audits.length, 1);
  assert.equal(paused.audits[0].objectId, record.recordId);
  assert.equal(paused.audits[0].actor, 'owner');
  assert.equal(paused.audits[0].action, 'record_paused');

  const multi = h.settings.listAudit(owner({ actions: ['record_paused', 'record_resumed'] }));
  assert.equal(multi.total, 2);
  assert.deepEqual(multi.audits.map((row) => row.action).sort(), ['record_paused', 'record_resumed']);

  assert.equal(h.settings.listAudit(owner({ actor: 'owner' })).total >= 6, true);
  assert.equal(h.settings.listAudit(owner({ objectType: 'am_record', action: 'record_forgotten' })).total, 0);
  assert.equal(h.settings.listAudit(owner({ objectId: record.recordId })).total >= 2, true);
  assert.equal(h.settings.listAudit(owner({ policyVersion: 'does-not-exist' })).total, 0);

  const query = h.settings.listAudit(owner({ query: 'paused' }));
  assert.equal(query.ok, true);
  assert.equal(query.total >= 2, true);
  assert.equal(query.audits.every((row) => JSON.stringify(row).toLowerCase().includes('paused')), true);

  assert.equal(h.settings.listAudit(owner({ since: T0 })).total >= 8, true);
  assert.equal(h.settings.listAudit(owner({ until: '2020-01-01T00:00:00.000Z' })).total, 0);
  assert.equal(h.settings.listAudit(owner({ since: 'not-a-time' })).code, 'INVALID');
  assert.equal(h.settings.listAudit(owner({ action: 123 })).code, 'INVALID');
  assert.equal(h.settings.listAudit(owner({ since: T1, until: T0 })).code, 'INVALID');

  const page1 = h.settings.listAudit(owner({ limit: 2, offset: 0 }));
  const page2 = h.settings.listAudit(owner({ limit: 2, offset: 2 }));
  assert.equal(page1.count, 2);
  assert.equal(page2.count, 2);
  assert.equal(page1.total, all.total);
  assert.notDeepEqual(page1.audits.map((row) => row.id), page2.audits.map((row) => row.id));

  const ascending = h.settings.listAudit(owner({ limit: 1000, order: 'asc' }));
  assert.equal(ascending.descending, false);
  assert.equal(ascending.audits[0].at <= ascending.audits.at(-1).at, true);

  // Audit rows are hashes/ids/enums only: no gist/herWords/term text leaks.
  const serialized = JSON.stringify(all.audits);
  assert.equal(serialized.includes('猫头鹰'), false);
  assert.equal(serialized.includes('猫头鹰原来能认人'), false);

  // Denied filters do not return rows (and cannot leak via an error detail).
  const denied = h.settings.listAudit(GROUP);
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'NOT_OWNER');
  assert.deepEqual(denied.audits, []);
});

contractTest('settings: export excludes DoNotMention hits and forgotten records; redact default; export is audited', async (t) => {
  const h = await createHarness(t);
  const keep = seedCuriosity(h, {
    key: 'export-keep',
    gist: '猫头鹰能认出饲养员的脸',
    questionWords: '猫头鹰怎么认人？export-keep',
    herWords: '猫头鹰的普通原文',
  });
  const hidden = seedCuriosity(h, {
    key: 'export-dnm',
    gist: '渡鸦的巢穴位置',
    questionWords: '渡鸦住在哪里？export-dnm',
    herWords: '渡鸦被禁的原文',
  });
  const forgotten = seedCuriosity(h, {
    key: 'export-forgotten',
    gist: '雪豹观察笔记',
    questionWords: '雪豹怎么生活？export-forgotten',
    herWords: '雪豹被删原文',
  });
  const sensitive = h.repo.insertRecord(rawRecord({
    id: 'rec_export_sensitive',
    gist: '家人的健康细节',
    herWords: '家人说过的话',
    sensitivity: 'family',
  }));

  assert.equal(h.settings.addDoNotMention(owner({
    opKey: 'export-dnm-add', scope: OWNER_DESK, target: { kind: 'term', ref: '渡鸦' },
  })).ok, true);
  assert.equal(h.settings.deleteRecord(owner({
    opKey: 'export-delete', recordId: forgotten.recordId,
  })).ok, true);

  const beforeAudits = h.repo.findAudits({}).length;
  const exported = h.settings.exportData(owner());
  assert.equal(exported.ok, true);
  assert.equal(exported.format, 'associative-memory-export.v1');
  assert.equal(exported.redacted, true);
  assert.equal(exported.count, 2);
  assert.equal(exported.counts.records, 2);
  assert.equal(exported.counts.omittedDoNotMention, 1);
  assert.ok(exported.counts.omittedForgotten >= 1);
  assert.deepEqual(
    exported.records.map((row) => row.id).sort(),
    [keep.recordId, sensitive.id].sort(),
  );
  const sensitiveOut = exported.records.find((row) => row.id === sensitive.id);
  assert.equal(sensitiveOut.gist, '[redacted:sensitive]');
  assert.equal(sensitiveOut.herWords, '[redacted:sensitive]');
  const keepOut = exported.records.find((row) => row.id === keep.recordId);
  assert.equal(keepOut.gist, '猫头鹰能认出饲养员的脸');
  assert.equal(keepOut.herWords, '猫头鹰的普通原文');

  const serialized = JSON.stringify(exported);
  assert.equal(serialized.includes(hidden.recordId), false);
  assert.equal(serialized.includes(forgotten.recordId), false);
  assert.equal(serialized.includes('渡鸦'), false);
  assert.equal(serialized.includes('雪豹'), false);
  assert.equal(serialized.includes('家人说过的话'), false);
  assert.equal(exported.audits, undefined);

  const exportedAudits = h.repo.findAudits({ action: SETTINGS_AUDIT.EXPORTED });
  assert.equal(exportedAudits.length, 1);
  assert.equal(exportedAudits[0].actor, 'owner');
  assert.equal(exportedAudits[0].objectType, 'export');
  assert.match(exportedAudits[0].afterHash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(exportedAudits[0]).includes('猫头鹰'), false);
  assert.equal(JSON.stringify(exportedAudits[0]).includes('渡鸦'), false);
  assert.equal(h.repo.findAudits({}).length, beforeAudits + 1);

  // Explicit redact:false is still owner-only and still excludes DNM/forgotten.
  const full = h.settings.exportData(owner({ redact: false }));
  assert.equal(full.ok, true);
  assert.equal(full.redacted, false);
  assert.deepEqual(full.records.map((row) => row.id).sort(), [keep.recordId, sensitive.id].sort());
  const fullSensitive = full.records.find((row) => row.id === sensitive.id);
  assert.equal(fullSensitive.gist, '家人的健康细节');
  assert.equal(JSON.stringify(full).includes('渡鸦'), false);
  assert.equal(JSON.stringify(full).includes('雪豹'), false);

  // recordIds targeting a forgotten record yields nothing.
  const byId = h.settings.exportData(owner({ recordIds: [forgotten.recordId] }));
  assert.equal(byId.ok, true);
  assert.equal(byId.records.length, 0);
  assert.equal(JSON.stringify(byId).includes('雪豹'), false);

  // exportJson mirrors the same filtered payload as valid JSON.
  const jsonExport = h.settings.exportJson(owner());
  assert.equal(jsonExport.ok, true);
  assert.equal(typeof jsonExport.json, 'string');
  const parsed = JSON.parse(jsonExport.json);
  assert.equal(parsed.format, 'associative-memory-export.v1');
  assert.equal(parsed.records.length, 2);
  assert.equal(jsonExport.json.includes('渡鸦'), false);
  assert.equal(jsonExport.json.includes('雪豹'), false);
  assert.equal(JSON.stringify(parsed).includes('家人说过的话'), false);

  // Non-owner export is denied and writes no export audit.
  const auditsBeforeDenied = h.repo.findAudits({}).length;
  const denied = h.settings.exportData(GROUP);
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'NOT_OWNER');
  assert.deepEqual(denied.records, []);
  assert.equal(h.repo.findAudits({}).length, auditsBeforeDenied);
});

contractTest('settings: disconnect request is pending + audited; after owner confirmation the whole settings surface fails closed', async (t) => {
  const h = await createHarness(t);
  const record = seedCuriosity(h, { key: 'disconnect' });

  const first = h.settings.requestDisconnect(owner({ opKey: 'disconnect-1', reason: '主人要断开' }));
  assert.equal(first.ok, true);
  assert.equal(first.pending, true);
  assert.equal(typeof first.requestId, 'string');
  assert.equal(h.descriptor.isEnabled(), true, 'requesting disconnect does not flip enabled by itself');
  assert.equal(h.settings.getViewModel(owner()).ok, true);

  const disconnectAudits = h.repo.findAudits({ action: SETTINGS_AUDIT.DISCONNECT_REQUESTED });
  assert.equal(disconnectAudits.length, 1);
  assert.equal(disconnectAudits[0].actor, 'owner');
  assert.equal(disconnectAudits[0].objectType, 'connection');
  assert.equal(disconnectAudits[0].objectId, 'settings-owner');
  assert.match(disconnectAudits[0].beforeHash, /^[0-9a-f]{64}$/);
  assert.match(disconnectAudits[0].afterHash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(disconnectAudits[0]).includes('主人要断开'), false);

  // Same opKey + same payload replays without calling requestConnection again.
  const replay = h.settings.requestDisconnect(owner({ opKey: 'disconnect-1', reason: '主人要断开' }));
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.requestId, first.requestId);
  assert.equal(h.repo.findAudits({ action: SETTINGS_AUDIT.DISCONNECT_REQUESTED }).length, 1);
  assert.equal(h.service.pendingRequests().filter((row) => row.enabled === false).length, 1);

  // The fish owner-side confirmation is the authority that flips enabled.
  assert.equal(h.service.confirmConnectionByOwner(first.requestId).ok, true);
  assert.equal(h.descriptor.isEnabled(), false);
  assert.equal(h.handle.status().connected, false);

  const closedCalls = [
    h.settings.getViewModel(owner()),
    h.settings.getOverview(owner()),
    h.settings.connectionStatus(owner()),
    h.settings.list(owner()),
    h.settings.search(owner({ query: '猫头鹰' })),
    h.settings.get(owner({ id: record.recordId })),
    h.settings.whyRemembered(owner({ recordId: record.recordId })),
    h.settings.listAudit(owner()),
    h.settings.anchorReviewQueue(owner()),
    h.settings.listDoNotMentions(owner()),
    h.settings.exportData(owner()),
    h.settings.exportJson(owner()),
    h.settings.pauseRecord(owner({ opKey: 'disconnect-pause', recordId: record.recordId })),
    h.settings.resumeRecord(owner({ opKey: 'disconnect-resume', recordId: record.recordId })),
    h.settings.deleteRecord(owner({ opKey: 'disconnect-delete', recordId: record.recordId })),
    h.settings.retractRecord(owner({ opKey: 'disconnect-retract', recordId: record.recordId })),
    h.settings.addDoNotMention(owner({
      opKey: 'disconnect-dnm', scope: OWNER_DESK, target: { kind: 'term', ref: '猫头鹰' },
    })),
    h.settings.pauseGlobal(owner({ opKey: 'disconnect-global-pause' })),
    h.settings.reviewAnchor(owner({
      opKey: 'disconnect-review', recordId: record.recordId, decision: 'retract',
    })),
    h.settings.requestDisconnect(owner({ opKey: 'disconnect-2' })),
  ];
  for (const result of closedCalls) {
    assert.equal(result.ok, false);
    assert.equal(result.code, 'NOT_OWNER');
  }
  assert.equal(closedCalls[0].connection, undefined);
  assert.equal(closedCalls[0].memory, undefined);
  assert.equal(closedCalls[2].connection, undefined);
  assert.deepEqual(closedCalls[7].audits, []);

  // Public handle paths fail closed as well (Session Gate).
  const deniedRecall = h.handle.recall({ ...OWNER, query: '猫头鹰', topK: 5 });
  assert.equal(deniedRecall.ok, false);
  assert.deepEqual(deniedRecall.hits, []);
  assert.deepEqual(deniedRecall.errors, ['NOT_OWNER']);
  assert.equal(h.handle.read({ ...OWNER, id: record.recordId }), null);
  const deniedWrite = h.handle.write({
    ...OWNER,
    action: 'open_question',
    request: {
      opKey: 'disconnect-open',
      herWords: '断开时不该开新问题',
      whyInteresting: '断开测试',
      gap: { missing: '断开时的缺口' },
      whyNow: '这一轮她自己问起',
    },
  });
  assert.equal(deniedWrite.ok, false);
  assert.equal(deniedWrite.code, 'NOT_OWNER');

  // No state changed after the disconnect: the record row is intact and no
  // record/audit was added by the denied calls.
  assert.equal(h.repo.getRecord(record.recordId).state, 'provisional');
  assert.equal(h.repo.findAudits({ action: SETTINGS_AUDIT.DISCONNECT_REQUESTED }).length, 1);
  assert.equal(h.repo.findAudits({ action: 'record_forgotten' }).length, 0);
});

contractTest('settings regression: every review decision requires an anchor and a reviewable state', async (t) => {
  const h = await createHarness(t);
  const curiosity = seedCuriosity(h, { key: 'review-guard-nonanchor' });

  for (const decision of ['retract', 'delete', 'renew']) {
    const result = h.settings.reviewAnchor(owner({
      opKey: `review-guard-${decision}`,
      recordId: curiosity.recordId,
      decision,
      ...(decision === 'renew' ? { reviewAt: T3 } : {}),
    }));
    assert.equal(result.ok, false, `non-anchor ${decision} must be rejected`);
    assert.equal(result.code, 'INVALID');
  }
  assert.equal(h.repo.getRecord(curiosity.recordId).state, 'provisional');
  assert.equal(h.repo.getTombstone(curiosity.recordId), null);
  assert.equal(h.repo.findTouches({}).length, 0);

  // A retracted anchor is not reviewable again, for retract either.
  const retractedAnchor = seedAnchor(h, { key: 'review-guard-retracted', reviewAt: T1 });
  assert.equal(h.settings.retractRecord(owner({
    opKey: 'review-guard-control-retract', recordId: retractedAnchor,
  })).ok, true);
  const again = h.settings.reviewAnchor(owner({
    opKey: 'review-guard-retract-retracted', recordId: retractedAnchor, decision: 'retract',
  }));
  assert.equal(again.ok, false);
  assert.equal(again.code, 'INVALID');
  assert.equal(h.repo.getRecord(retractedAnchor).state, 'retracted');

  // An anchor can be deleted through a review decision; afterwards it is closed.
  const deletedAnchor = seedAnchor(h, { key: 'review-guard-deleted', reviewAt: T1 });
  const deleted = h.settings.reviewAnchor(owner({
    opKey: 'review-guard-delete-anchor', recordId: deletedAnchor, decision: 'delete',
  }));
  assert.equal(deleted.ok, true);
  assert.equal(h.repo.getRecord(deletedAnchor).state, 'forgotten');
  assert.ok(h.repo.getTombstone(deletedAnchor));
  assert.equal(h.settings.reviewAnchor(owner({
    opKey: 'review-guard-renew-deleted', recordId: deletedAnchor, decision: 'renew', reviewAt: T3,
  })).code, 'INVALID');
});

contractTest('settings regression: export ignores forged channelId and caller now', async (t) => {
  const h = await createHarness(t);
  const ownerRecord = seedCuriosity(h, { key: 'export-guard-owner' });
  const groupId = 'rec_settings_group_secret';
  h.repo.insertRecord(rawRecord({
    id: groupId,
    scope: 'group:g1',
    gist: '群聊里的秘密',
    herWords: '群聊里的秘密原话',
  }));

  const normal = h.settings.exportData(owner());
  assert.equal(normal.ok, true);
  assert.equal(normal.records.some((row) => row.id === groupId), false);
  assert.ok(normal.records.some((row) => row.id === ownerRecord.recordId));

  // A top-level channelId from the caller must not switch the export scope.
  const forged = h.settings.exportData(owner({ channelId: 'group:g1' }));
  assert.equal(forged.ok, true, JSON.stringify(forged));
  assert.equal(forged.records.some((row) => row.id === groupId), false);
  assert.equal(JSON.stringify(forged).includes('群聊里的秘密'), false);

  const forgedJson = h.settings.exportJson(owner({ channelId: 'group:g1' }));
  assert.equal(forgedJson.ok, true);
  assert.equal(forgedJson.json.includes('群聊里的秘密'), false);

  // Caller-supplied now must not expire an active DoNotMention that still hides
  // the record at the provider's clock (T0), even though T2 is after expiry.
  const dnmRecord = seedCuriosity(h, {
    key: 'export-guard-now',
    gist: '渡鸦的巢穴位置',
    questionWords: '渡鸦住在哪里？export-guard-now',
    herWords: '渡鸦被禁的原文',
  });
  const added = h.settings.addDoNotMention(owner({
    opKey: 'export-guard-dnm',
    scope: OWNER_DESK,
    target: { kind: 'term', ref: '渡鸦' },
    expiresAt: T1,
  }));
  assert.equal(added.ok, true);

  const before = h.settings.exportData(owner());
  assert.equal(before.ok, true);
  assert.equal(before.records.some((row) => row.id === dnmRecord.recordId), false);
  const bypass = h.settings.exportData(owner({ now: T2 }));
  assert.equal(bypass.ok, true);
  assert.equal(bypass.records.some((row) => row.id === dnmRecord.recordId), false);
  assert.equal(JSON.stringify(bypass).includes('渡鸦'), false);
  assert.equal(h.settings.exportJson(owner({ now: T2 })).json.includes('渡鸦'), false);
});

contractTest('settings: safety anchor notices are exposed in the owner view-model and can be acked/revoked', async (t) => {
  const h = await createHarness(t);
  const created = h.handle.write({
    ...OWNER,
    action: 'record_anchor',
    request: {
      opKey: 'settings-safety-anchor-1',
      anchorKind: 'safety',
      gist: '楼梯第三级踏板松了，上楼别踩空',
      anchorSourceRef: 'owner-msg:settings-safety-1',
      ownerConfirmed: true,
      reviewAt: T1,
    },
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.ok(created.safetyNotice);
  const recordId = created.recordId;

  let view = h.settings.getViewModel(owner());
  assert.equal(view.ok, true, JSON.stringify(view));
  assert.equal(view.safetyNotices.total, 1);
  assert.equal(view.safetyNotices.pendingCount, 1);
  assert.equal(view.counts.pendingSafetyNotices, 1);
  assert.equal(view.safetyNotices.notices[0].recordId, recordId);
  assert.equal(view.safetyNotices.notices[0].status, 'pending');
  assert.equal(view.safetyNotices.notices[0].gist, '楼梯第三级踏板松了，上楼别踩空');
  assert.ok(view.safetyNotices.notices[0].message.includes('请主人确认'));
  assert.ok(view.capabilities.includes('safetyNotices.acknowledge'));
  assert.ok(view.navigation.some((item) => item.id === 'safetyNotices'));

  // Other channels / unbound sessions never see the safety notice.
  const denied = h.settings.getViewModel({ sessionId: 'group-1', context: { channelId: 'group:g1' } });
  assert.equal(denied.ok, false);
  assert.equal(denied.view, null);
  assert.equal(JSON.stringify(denied).includes(recordId), false);

  const acked = h.settings.acknowledgeSafetyNotice(owner({
    opKey: 'settings-safety-ack', noticeId: recordId,
  }));
  assert.equal(acked.ok, true, JSON.stringify(acked));
  view = h.settings.getViewModel(owner());
  assert.equal(view.safetyNotices.pendingCount, 0);
  assert.equal(view.counts.pendingSafetyNotices, 0);
  assert.equal(view.safetyNotices.notices[0].status, 'acknowledged');

  const revoked = h.settings.revokeSafetyNotice(owner({
    opKey: 'settings-safety-revoke', noticeId: recordId,
  }));
  assert.equal(revoked.ok, true, JSON.stringify(revoked));
  view = h.settings.getViewModel(owner());
  assert.equal(view.safetyNotices.notices[0].status, 'revoked');
  assert.equal(view.safetyNotices.notices[0].canRevoke, false);
  assert.equal(view.safetyNotices.notices[0].message.includes('请主人确认'), false);
});

contractTest('settings: a sensitive safety anchor reaches the view-model only after the sensitive card is accepted', async (t) => {
  const h = await createHarness(t);
  const gist = '主人对青霉素过敏，需要随身带药。';
  const staged = h.handle.write({
    ...OWNER,
    action: 'record_anchor',
    request: {
      opKey: 'settings-safety-sensitive-1',
      anchorKind: 'safety',
      gist,
      anchorSourceRef: 'owner-msg:settings-safety-sensitive-1',
      ownerConfirmed: true,
      reviewAt: T1,
    },
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.pending, true, 'the health words must stage a pending sensitive card');
  assert.equal(staged.recordId, undefined);

  let view = h.settings.getViewModel(owner());
  assert.equal(view.safetyNotices.total, 0);
  assert.equal(view.counts.pendingSafetyNotices, 0);
  assert.equal(view.counts.pendingSensitiveCards, 1);

  const accepted = h.handle.internal.control.resolveSensitiveCard(owner({
    opKey: 'settings-safety-sensitive-accept',
    cardId: staged.cardId,
    action: 'accept',
    by: 'owner',
  }));
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const recordId = accepted.recordId;
  assert.ok(recordId);

  view = h.settings.getViewModel(owner());
  assert.equal(view.safetyNotices.total, 1);
  assert.equal(view.safetyNotices.pendingCount, 1);
  assert.equal(view.counts.pendingSafetyNotices, 1);
  assert.equal(view.safetyNotices.notices[0].recordId, recordId);
  assert.equal(view.safetyNotices.notices[0].gist, gist);
  assert.equal(view.safetyNotices.notices[0].status, 'pending');
});
