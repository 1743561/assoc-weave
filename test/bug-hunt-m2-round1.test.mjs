/**
 * M2 round 1 — independent bug hunt probes (settings service, consolidate
 * provider wiring, M0-05 probe evidence).
 *
 * Only this file and design/bug-hunt-m2-round1.md are new; source is untouched.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { createAssociativeMemoryProvider, PROVIDER_ID } from '../src/provider/associative-memory-provider.mjs';
import { createFakeAssociativeMemoryService } from '../src/contract/fake-associative-memory-service.mjs';
import { loadAssociativeMemoryContract } from '../src/contract/fish-contract-loader.mjs';
import { CONSOLIDATE_AUDIT } from '../src/services/consolidate-service.mjs';
import { SETTINGS_AUDIT } from '../src/services/settings-service.mjs';
import { GLOBAL_PAUSE_META_KEY } from '../src/services/control-flags.mjs';

const loaded = await loadAssociativeMemoryContract();
const contractTest = (name, fn) => {
  if (loaded) return test(name, fn);
  return test(name, () => assert.fail('M0 contract gate: real fish memory contract module is missing'));
};

const T0 = '2026-12-27T04:00:00.000Z';
const T1 = '2026-12-28T04:00:00.000Z';
const T2 = '2026-12-29T04:00:00.000Z';
const T3 = '2027-01-05T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const OWNER = { sessionId: 'desk-1', context: { channelId: OWNER_DESK } };
const GROUP = { sessionId: 'group-1', context: { channelId: 'group:g1' } };

const SESSIONS = [
  { id: 'desk-1', channelId: OWNER_DESK },
  { id: 'desk-2', channelId: OWNER_DESK },
  { id: 'group-1', channelId: 'group:g1' },
];

const owner = (extra = {}) => ({ ...OWNER, ...extra });

let seedCounter = 0;
const keyOf = (prefix) => `${prefix}-${++seedCounter}`;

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
    newId: (prefix) => `${prefix}_bh${++seq}`,
    dataPath: 'C:/associative-memory/bh.sqlite',
  });
  const service = await createFakeAssociativeMemoryService({
    loaded,
    ownerId: 'bh-owner',
    sessions: SESSIONS,
    paused: options.paused === true,
  });
  const unregister = service.registerProvider(provider);
  t.after(() => unregister());
  const handle = service.connect(PROVIDER_ID);
  const descriptor = service.descriptorFor(PROVIDER_ID);
  const requested = descriptor.requestConnection({ enabled: true });
  assert.equal(service.confirmConnectionByOwner(requested.requestId).ok, true);
  assert.equal(handle.bindSession('desk-1', { channelId: OWNER_DESK }).ok, true);
  return { db, repo, provider, service, handle, descriptor, settings: handle.internal.settings, clock };
}

function seedCuriosity(h, options = {}) {
  const key = options.key ?? keyOf('seed');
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
      herWords: options.herWords ?? '猫头鹰原来能认人',
      curious: true,
      decision: 'commit',
      candidate: { kind: 'semantic', gist: options.gist ?? '猫头鹰能认出饲养员的脸' },
    },
  });
  assert.equal(appraised.ok, true, JSON.stringify(appraised));
  return { recordId: appraised.recordId, questionId: opened.questionId };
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
// Verify-only checks (pass): M0-05 artifact consistency and bind failure
// recovery. These do not assert a source bug; they pin down "report 真假".
// ---------------------------------------------------------------------------
import { readFileSync } from 'node:fs';

test('M0-05 report artifacts: summary matches full data and the claimed bind/wake counts hold', () => {
  const full = JSON.parse(readFileSync(new URL('../fixtures/evidence/m0-05/m0-05-full.json', import.meta.url)));
  const report = JSON.parse(readFileSync(new URL('../fixtures/evidence/m0-05/m0-05-report.json', import.meta.url)));
  const host = JSON.parse(readFileSync(new URL('../fixtures/evidence/m0-05/host-report.json', import.meta.url)));
  assert.deepEqual(full.summary, report);
  assert.equal(host.ok, true);
  assert.equal(host.registered.turns, true);
  assert.equal(host.registered.identity, true);
  assert.equal(full.binds.length, 3);
  assert.deepEqual(full.binds.map((bind) => Boolean(bind.context?.projection)), [false, true, true]);
  assert.equal(full.steps.length, 2);
  assert.deepEqual(full.steps.map((step) => step.bindCalls.length), [1, 1]);
  // The isolated session has been resumed for later reruns; the host turn is
  // not a fixed constant. The invariant is that both pre-steps belong to the
  // same (non-initial) host turn and match the refreshed report.
  const hostTurns = full.steps.map((step) => step.turn);
  assert.ok(hostTurns[0] > 1);
  assert.ok(hostTurns.every((turn) => turn === hostTurns[0]));
  assert.deepEqual(report.steps.map((step) => step.turn), hostTurns);
  assert.equal(new Set(full.binds.filter((b) => b.context?.projection).map((b) => b.context.projection.turnId)).size, 1);
  assert.deepEqual(report.wakeNowConclusion.map((row) => row.textLength), [0, 20]);
  assert.equal(report.wakeNowConclusion[1].text, 'M0_05_WAKE_NOW_TOKEN');
});

contractTest('M0-05 recovery: a failed bindSession (wrong channel) fails closed and a correct rebind recovers', async (t) => {
  const h = await createHarness(t);
  const record = seedCuriosity(h, { key: 'bind-recovery' });
  const failed = h.handle.bindSession('desk-1', { channelId: 'group:g1' });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'NOT_OWNER');
  assert.equal(h.settings.getViewModel(owner()).code, 'NOT_OWNER');
  assert.equal(h.handle.recall({ ...OWNER, query: '猫头鹰', topK: 5 }).ok, false);
  const rebound = h.handle.bindSession('desk-1', { channelId: OWNER_DESK });
  assert.equal(rebound.ok, true, JSON.stringify(rebound));
  assert.equal(h.settings.getViewModel(owner()).ok, true);
  const after = await h.handle.read({ ...OWNER, id: record.recordId });
  assert.equal(after?.ref?.id, record.recordId);
});

// ---------------------------------------------------------------------------
// BH-M2-01: reviewAnchor's retract/delete decisions skip the anchor-only guard
// ---------------------------------------------------------------------------
contractTest('BH M2-01: reviewAnchor retract/delete on a non-anchor record bypasses the anchor-only contract', async (t) => {
  const h = await createHarness(t);
  const curiosity = seedCuriosity(h, { key: 'bh-nonanchor-review' });

  // The report says: "非法（非 anchor ...）→ INVALID，不改行".
  // Renew does enforce it:
  const renew = h.settings.reviewAnchor(owner({
    opKey: 'bh-review-renew-nonanchor', recordId: curiosity.recordId, decision: 'renew', reviewAt: T3,
  }));
  assert.equal(renew.code, 'INVALID', 'renew rejects a non-anchor');

  // But retract / delete forward to control without the anchor/state check.
  const retract = h.settings.reviewAnchor(owner({
    opKey: 'bh-review-retract-nonanchor', recordId: curiosity.recordId, decision: 'retract',
  }));
  assert.equal(retract.ok, false, 'non-anchor must be INVALID for retract too');
  assert.equal(retract.code, 'INVALID');
  assert.equal(h.repo.getRecord(curiosity.recordId).state, 'provisional');
});

// ---------------------------------------------------------------------------
// BH-M2-04: settings.exportData does NOT normalize the top-level channelId the
// way the handle cleanup wrapper does. A forged channelId reaches
// cleanup.exportData, which trusts it for the scope + DNM hard filter.
// ---------------------------------------------------------------------------
contractTest('BH M2-04: settings.exportData passes a forged top-level channelId into cleanup scope filter', async (t) => {
  const h = await createHarness(t);
  const ownerRec = seedCuriosity(h, { key: 'bh-scope-owner' });
  const groupId = 'rec_bh_group_secret';
  h.repo.insertRecord(rawRecord({
    id: groupId,
    scope: 'group:g1',
    gist: '群聊里的秘密',
    herWords: '群聊里的秘密原话',
  }));

  const normal = h.settings.exportData(owner());
  assert.equal(normal.ok, true, JSON.stringify(normal));
  assert.equal(normal.records.some((r) => r.id === groupId), false, 'default owner export omits group scope');

  // control: the handle cleanup path normalizes the same spoofed field.
  const viaCleanup = h.handle.internal.cleanup.exportData(owner({ channelId: 'group:g1' }));
  assert.equal(viaCleanup.ok, true);
  assert.equal(viaCleanup.records.some((r) => r.id === groupId), false);
  assert.ok(ownerRec.recordId);

  // The handle's own cleanup wrapper strips/overwrites req.channelId
  // (cleanupRequestOf); settings.exportData calls cleanup directly instead.
  const forged = h.settings.exportData(owner({ channelId: 'group:g1' }));
  assert.equal(forged.ok, true, JSON.stringify(forged));
  assert.equal(forged.records.some((r) => r.id === groupId), false,
    'owner:desk settings export must not be switched to group scope by a top-level channelId');
  assert.equal(JSON.stringify(forged).includes('群聊里的秘密'), false);
});

// ---------------------------------------------------------------------------
// BH-M2-02: export accepts a caller "now" (through settings) that can expire
// an active DoNotMention that should still block the text.
// ---------------------------------------------------------------------------
contractTest('BH M2-02: settings.exportData forwards caller now and lets an active DoNotMention expire', async (t) => {
  const h = await createHarness(t);
  const rec = seedCuriosity(h, {
    key: 'bh-export-now',
    gist: '渡鸦的巢穴位置',
    questionWords: '渡鸦住在哪里？bh-export-now',
    herWords: '渡鸦被禁的原文',
  });
  const added = h.settings.addDoNotMention(owner({
    opKey: 'bh-export-now-dnm',
    scope: OWNER_DESK,
    target: { kind: 'term', ref: '渡鸦' },
    expiresAt: T1,
  }));
  assert.equal(added.ok, true, JSON.stringify(added));

  const before = h.settings.exportData(owner());
  assert.equal(before.ok, true);
  assert.equal(before.records.length, 0, 'active DNM hides the record at provider now');

  // Caller-supplied now = after DNM expiry: settings passes req.now to cleanup.
  const bypass = h.settings.exportData(owner({ now: T2 }));
  assert.equal(bypass.ok, true);
  assert.equal(bypass.records.length, 0, 'caller now must not defeat the active DoNotMention');
  assert.equal(JSON.stringify(bypass).includes('渡鸦'), false);
});

// ---------------------------------------------------------------------------
// BH-M2-03: a repeated rollback with a fresh opKey after a "not top" / STALE
// attempt is fine; but a rolled-back change set can be repainted as applied by
// replaying the old apply opKey.
// ---------------------------------------------------------------------------
contractTest('BH M2-03: replaying an apply opKey after rollback reports ok/replayed although it is not applied', async (t) => {
  const h = await createHarness(t);
  const a = seedCuriosity(h, { key: 'bh-replay-a' });
  const b = seedCuriosity(h, { key: 'bh-replay-b' });
  const actions = [{ type: 'merge', keepId: a.recordId, memberIds: [b.recordId] }];
  const dry = h.handle.consolidate({ ...OWNER, dryRun: true, actions, now: T0 });
  assert.equal(dry.ok, true, JSON.stringify(dry));
  const opKey = 'bh-replay-apply';
  const applied = h.handle.consolidate({ ...OWNER, opKey, baseRevision: dry.revision, actions, now: T0 });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const rolled = h.handle.consolidate({
    ...OWNER, mode: 'rollback', changeSetId: applied.changeSetId, revision: '1', opKey: 'bh-replay-roll', now: T0,
  });
  assert.equal(rolled.ok, true, JSON.stringify(rolled));
  assert.equal(h.repo.getRecord(b.recordId).state, 'provisional');

  const replay = h.handle.consolidate({ ...OWNER, opKey, baseRevision: dry.revision, actions, now: T0 });
  assert.equal(replay.replayed, true);
  assert.notEqual(replay.ok, true, 'a replay of a rolled-back apply must not look like an applied change');
  assert.equal(h.repo.getRecord(b.recordId).state, 'provisional');
});
