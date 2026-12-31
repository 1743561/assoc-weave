import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MEMORY_PROTOCOL_SNAPSHOT,
  MEMORY_VERSION_SNAPSHOT,
} from '../src/contract/contract-shape.mjs';
import { DAY_MS } from '../src/core/constants.mjs';
import { newCuriosityRecord } from '../src/core/lifecycle.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import {
  CURIOSITY_DECAY_AUDIT,
  createCuriosityDecay,
} from '../src/services/curiosity-decay.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { closeDb, openDb } from '../src/storage/sqlite.mjs';

// All timestamps are fixed literals. Each SQLite database is a synthetic file
// below os.tmpdir() and is removed in t.after; no real fish data is touched.
const T0 = '2027-01-01T00:00:00.000Z';
const T0_MS = Date.parse(T0);
const OWNER_DESK = 'owner:desk';

function isoAt(ms) {
  return new Date(T0_MS + ms).toISOString();
}

function tempRepo(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'associative-memory-m15-01-'));
  const file = path.join(dir, 'memory.sqlite');
  let repo = new Repository(file, { now: () => T0 });
  t.after(() => {
    try {
      repo.close();
    } catch {
      // already closed by the test
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    file,
    get repo() {
      return repo;
    },
    close() {
      repo.close();
    },
    reopen() {
      repo.close();
      repo = new Repository(file, { now: () => T0 });
      return repo;
    },
  };
}

let decayIdSeq = 0;

function makeDecay(repo, options = {}) {
  return createCuriosityDecay({
    repository: repo,
    // Shared across service instances in this file so a reopen/rebuild gets
    // fresh audit ids (the real default id factory is randomUUID too).
    newId: (prefix) => `${prefix}_decay_${++decayIdSeq}`,
    ...options,
  });
}

/** Insert a curiosity row built by the core fixture factory. */
function addCuriosity(repo, id, overrides = {}) {
  const record = newCuriosityRecord({
    id,
    now: T0,
    gist: `gist for ${id}`,
    herWords: `her words for ${id}`,
    ...overrides,
  });
  delete record.evidenceIds;
  return repo.insertRecord(record);
}

/** Insert an anchor row (entry=anchor) with valid anchor CHECK fields. */
function addAnchor(repo, id, overrides = {}) {
  return repo.insertRecord({
    id,
    kind: 'episodic',
    entry: 'anchor',
    domain: 'self',
    gist: `anchor gist ${id}`,
    herWords: null,
    anchorKind: 'commitment',
    anchorSourceRef: `anchor-source:${id}`,
    ownerConfirmed: true,
    reviewAt: isoAt(DAY_MS),
    confidence: 0.9,
    importance: 0.9,
    state: 'active',
    validFrom: T0,
    validTo: isoAt(DAY_MS),
    expiresAt: isoAt(DAY_MS),
    scope: OWNER_DESK,
    lastTouchedAt: T0,
    policyVersion: 'v1.1',
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  });
}

/** Build the minimal question/inquiry/evidence chain and link one into a record. */
function linkEvidence(repo, recordId) {
  const interestId = `${recordId}-interest`;
  const questionId = `${recordId}-question`;
  const inquiryId = `${recordId}-inquiry`;
  const evidenceId = `${recordId}-evidence`;
  repo.insertInterest({
    id: interestId,
    herWords: '一个她想弄明白的问题',
    whyInteresting: '想知道答案',
    state: 'open',
    seenAt: T0,
    createdAt: T0,
    updatedAt: T0,
  });
  repo.insertQuestion({
    id: questionId,
    interestId,
    text: '一个待查的问题',
    herWords: '一个她想弄明白的问题',
    gap: { known: [], missing: '还缺的部分', guesses: [] },
    whyNow: '此刻想问',
    origin: 'conversation',
    createdAt: T0,
    updatedAt: T0,
  });
  repo.insertInquiry({
    id: inquiryId,
    questionId,
    trigger: 'manual',
    policyVersion: 'v1.1',
    startedAt: T0,
    createdAt: T0,
    updatedAt: T0,
  });
  repo.insertEvidence({
    id: evidenceId,
    questionId,
    inquiryId,
    kind: 'said',
    quote: '一条逐字保存的原始证据',
    accessedAt: T0,
    verification: 'attested_by_her',
    createdAt: T0,
    updatedAt: T0,
  });
  repo.linkRecordEvidence(recordId, evidenceId);
  return evidenceId;
}

function recordAudits(repo, id) {
  return repo.findAudits({ objectType: 'am_record', objectId: id });
}

function countIdempotencyRows(file) {
  const db = openDb(file);
  try {
    return db.prepare('SELECT COUNT(*) AS n FROM am_idempotency').get().n;
  } finally {
    closeDb(db);
  }
}

function makeDescriptor() {
  const flags = { enabled: true, paused: false };
  const descriptor = {
    protocol: MEMORY_PROTOCOL_SNAPSHOT,
    versionRange: MEMORY_VERSION_SNAPSHOT,
    id: 'dsh-fish:m15-owner',
    label: 'm15 decay test descriptor',
    version: '1.0.0',
    ownerId: 'm15-owner',
    requires: [],
    isEnabled: () => flags.enabled,
    isPaused: () => flags.paused,
    setEnabled: (value) => {
      flags.enabled = value === true;
    },
    ownsSession: (sessionId) => sessionId === 'desk-1',
    sessions: () => [{ id: 'desk-1', channelId: OWNER_DESK }],
    requestConnection: () => ({ ok: true }),
    transferStatus: () => ({ state: 'idle' }),
    sessionContext: () => null,
    beforeMemoryStep: () => null,
    contextForStep: () => null,
    sanitizeMemory: (value) => value,
    acceptHuman: () => null,
  };
  return { descriptor, flags };
}

const INERT_RECALL_PORT = Object.freeze({
  recall: () => ({ ok: true, hits: [], gaps: [], files: [], errors: [] }),
  read: () => null,
});

// ---------------------------------------------------------------------------
// Age boundaries and absolute clock
// ---------------------------------------------------------------------------

test('decay boundary: 13.999d stays fresh, exactly 14d becomes cooling', (t) => {
  const repo = tempRepo(t).repo;
  const now = isoAt(40 * DAY_MS);
  addCuriosity(repo, 'before-14', {
    state: 'provisional',
    lastTouchedAt: isoAt(40 * DAY_MS - (14 * DAY_MS - 1)),
  });
  addCuriosity(repo, 'at-14', {
    state: 'active',
    lastTouchedAt: isoAt(40 * DAY_MS - 14 * DAY_MS),
  });

  const result = makeDecay(repo).run({ now });
  assert.equal(result.ok, true);
  assert.equal(result.scanned, 2);
  assert.deepEqual(result.cooled, ['at-14']);
  assert.deepEqual(result.dormant, []);
  assert.deepEqual(result.expired, []);

  const before = repo.getRecord('before-14');
  assert.equal(before.curiosityState, 'fresh');
  assert.equal(before.downgradedAt, null);
  assert.equal(before.updatedAt, T0);

  const at = repo.getRecord('at-14');
  assert.equal(at.state, 'active', 'decay must not change the record state');
  assert.equal(at.curiosityState, 'cooling');
  assert.equal(at.downgradedAt, now);
  assert.equal(at.updatedAt, now);
  assert.equal(at.lastTouchedAt, isoAt(40 * DAY_MS - 14 * DAY_MS));
  assert.equal(recordAudits(repo, 'before-14').length, 0);
  assert.equal(recordAudits(repo, 'at-14').length, 1);
});

test('decay boundary: 27.999d stays cooling, 28d and 40d go dormant (cross-band catch-up)', (t) => {
  const repo = tempRepo(t).repo;
  const now = isoAt(40 * DAY_MS);
  addCuriosity(repo, 'before-28', {
    lastTouchedAt: isoAt(40 * DAY_MS - (28 * DAY_MS - 1)),
  });
  addCuriosity(repo, 'at-28', {
    lastTouchedAt: isoAt(40 * DAY_MS - 28 * DAY_MS),
  });
  addCuriosity(repo, 'at-40', {
    lastTouchedAt: T0,
    state: 'provisional',
  });

  const result = makeDecay(repo).run({ now });
  assert.equal(result.ok, true);
  assert.equal(result.scanned, 3);
  assert.deepEqual(result.cooled, ['before-28']);
  assert.deepEqual(result.dormant, ['at-28', 'at-40']);
  assert.equal(repo.getRecord('before-28').curiosityState, 'cooling');
  assert.equal(repo.getRecord('at-28').curiosityState, 'dormant');
  assert.equal(repo.getRecord('at-40').curiosityState, 'dormant');
  assert.equal(repo.getRecord('at-40').downgradedAt, now);
});

test('absolute age: later scans use lastTouchedAt, not the previous scan/downgradedAt', (t) => {
  const repo = tempRepo(t).repo;
  addCuriosity(repo, 'clock', { lastTouchedAt: T0 });
  const decay = makeDecay(repo);

  const first = decay.run({ now: isoAt(14 * DAY_MS) });
  assert.deepEqual(first.cooled, ['clock']);
  assert.equal(repo.getRecord('clock').curiosityState, 'cooling');
  assert.equal(repo.getRecord('clock').downgradedAt, isoAt(14 * DAY_MS));

  const second = decay.run({ now: isoAt(27 * DAY_MS) });
  assert.deepEqual(second.cooled, []);
  assert.deepEqual(second.dormant, []);
  assert.equal(repo.getRecord('clock').curiosityState, 'cooling');
  assert.equal(repo.getRecord('clock').downgradedAt, isoAt(14 * DAY_MS));
  assert.equal(recordAudits(repo, 'clock').length, 1);

  const third = decay.run({ now: isoAt(28 * DAY_MS) });
  assert.deepEqual(third.dormant, ['clock']);
  assert.equal(repo.getRecord('clock').curiosityState, 'dormant');
  assert.equal(repo.getRecord('clock').downgradedAt, isoAt(28 * DAY_MS));
  assert.equal(recordAudits(repo, 'clock').length, 2);
});

test('decay is down-only: a younger scan cannot promote cooling or dormant records', (t) => {
  const repo = tempRepo(t).repo;
  addCuriosity(repo, 'was-cooling', {
    curiosityState: 'cooling',
    downgradedAt: T0,
    lastTouchedAt: isoAt(39 * DAY_MS),
  });
  addCuriosity(repo, 'was-dormant', {
    curiosityState: 'dormant',
    downgradedAt: T0,
    lastTouchedAt: isoAt(39 * DAY_MS),
  });
  addCuriosity(repo, 'old-fresh', { lastTouchedAt: T0 });
  const decay = makeDecay(repo);

  const first = decay.run({ now: isoAt(40 * DAY_MS) });
  assert.deepEqual(first.cooled, []);
  assert.deepEqual(first.dormant, ['old-fresh']);

  const younger = decay.run({ now: isoAt(DAY_MS) });
  assert.equal(younger.ok, true);
  assert.deepEqual(younger.cooled, []);
  assert.deepEqual(younger.dormant, []);
  assert.equal(repo.getRecord('was-cooling').curiosityState, 'cooling');
  assert.equal(repo.getRecord('was-dormant').curiosityState, 'dormant');
  assert.equal(repo.getRecord('old-fresh').curiosityState, 'dormant');
  assert.equal(repo.getRecord('was-cooling').updatedAt, T0);
  assert.equal(repo.getRecord('was-dormant').updatedAt, T0);
  assert.equal(recordAudits(repo, 'was-cooling').length, 0);
  assert.equal(recordAudits(repo, 'was-dormant').length, 0);
  assert.equal(recordAudits(repo, 'old-fresh').length, 1);
});

// ---------------------------------------------------------------------------
// Scope: anchor and record-state filters
// ---------------------------------------------------------------------------

test('anchor rows never decay or expire and never get an audit (reviewAt is not state)', (t) => {
  const repo = tempRepo(t).repo;
  addAnchor(repo, 'anchor-due');
  addAnchor(repo, 'anchor-provisional', { state: 'provisional' });
  addCuriosity(repo, 'curiosity-control', { lastTouchedAt: T0 });
  const anchorBefore = repo.getRecord('anchor-due');

  const result = makeDecay(repo).run({ now: isoAt(40 * DAY_MS) });
  assert.equal(result.ok, true);
  assert.equal(result.scanned, 1, 'only entry=curiosity active/provisional rows are scanned');
  assert.deepEqual(result.dormant, ['curiosity-control']);
  assert.deepEqual(repo.getRecord('anchor-due'), anchorBefore);
  assert.equal(repo.getRecord('anchor-provisional').state, 'provisional');
  assert.equal(repo.getRecord('anchor-provisional').curiosityState, 'fresh');
  assert.equal(recordAudits(repo, 'anchor-due').length, 0);
  assert.equal(recordAudits(repo, 'anchor-provisional').length, 0);
});

test('only active/provisional curiosity rows are scanned; other states and scopes stay untouched', (t) => {
  const repo = tempRepo(t).repo;
  const skippedStates = ['expired', 'disputed', 'retracted', 'superseded', 'forgotten'];
  for (const state of skippedStates) {
    addCuriosity(repo, `skip-${state}`, {
      state,
      lastTouchedAt: T0,
      expiresAt: isoAt(DAY_MS),
    });
  }
  addCuriosity(repo, 'skip-other-scope', {
    scope: 'shared',
    lastTouchedAt: T0,
  });
  addCuriosity(repo, 'active-control', { state: 'active', lastTouchedAt: T0 });

  const now = isoAt(40 * DAY_MS);
  const result = makeDecay(repo).run({ now });
  assert.equal(result.ok, true);
  assert.equal(result.scanned, 1);
  assert.deepEqual(result.dormant, ['active-control']);
  for (const state of skippedStates) {
    const row = repo.getRecord(`skip-${state}`);
    assert.equal(row.state, state);
    assert.equal(row.curiosityState, 'fresh');
    assert.equal(recordAudits(repo, `skip-${state}`).length, 0);
  }
  assert.equal(repo.getRecord('skip-other-scope').curiosityState, 'fresh');
  assert.equal(recordAudits(repo, 'skip-other-scope').length, 0);
});

// ---------------------------------------------------------------------------
// Importance cooling floor
// ---------------------------------------------------------------------------

test('importance floor default: 0.79 reaches dormant, 0.8 and 1.0 stop at cooling', (t) => {
  const repo = tempRepo(t).repo;
  addCuriosity(repo, 'below-floor', { importance: 0.79, lastTouchedAt: T0 });
  addCuriosity(repo, 'at-floor', { importance: 0.8, lastTouchedAt: T0 });
  addCuriosity(repo, 'above-floor', { importance: 1, lastTouchedAt: T0 });

  const result = makeDecay(repo).run({ now: isoAt(40 * DAY_MS) });
  assert.equal(result.ok, true);
  assert.deepEqual(result.cooled, ['at-floor', 'above-floor']);
  assert.deepEqual(result.dormant, ['below-floor']);
  assert.equal(repo.getRecord('below-floor').curiosityState, 'dormant');
  assert.equal(repo.getRecord('at-floor').curiosityState, 'cooling');
  assert.equal(repo.getRecord('above-floor').curiosityState, 'cooling');
});

test('importance floor is configurable: threshold 0.9 works and coolingFloorEnabled:false disables it', (t) => {
  const repo = tempRepo(t).repo;
  addCuriosity(repo, 'below-09', { importance: 0.89, lastTouchedAt: T0 });
  addCuriosity(repo, 'at-09', { importance: 0.9, lastTouchedAt: T0 });

  const now = isoAt(40 * DAY_MS);
  const raised = makeDecay(repo, { coolingFloorThreshold: 0.9 });
  const raisedResult = raised.run({ now });
  assert.deepEqual(raisedResult.dormant, ['below-09']);
  assert.deepEqual(raisedResult.cooled, ['at-09']);
  assert.equal(repo.getRecord('at-09').curiosityState, 'cooling');

  addCuriosity(repo, 'floor-off', { importance: 1, lastTouchedAt: T0 });
  const disabled = makeDecay(repo, { coolingFloorEnabled: false });
  const disabledResult = disabled.run({ now: isoAt(40 * DAY_MS + 1) });
  assert.ok(disabledResult.dormant.includes('floor-off'));
  assert.equal(repo.getRecord('floor-off').curiosityState, 'dormant');

  const record = repo.getRecord('floor-off');
  assert.equal(record.importance, 1, 'the floor only caps the target; it never edits importance');
});

// ---------------------------------------------------------------------------
// Expiry
// ---------------------------------------------------------------------------

test('expiry boundary: one millisecond before stays active, at expiresAt becomes expired', (t) => {
  const repo = tempRepo(t).repo;
  const deadlineMs = T0_MS + 10 * DAY_MS;
  addCuriosity(repo, 'expires-at', {
    expiresAt: isoAt(10 * DAY_MS),
    confidence: 0.44,
    lastTouchedAt: T0,
  });
  const decay = makeDecay(repo);

  const before = decay.run({ now: isoAt(10 * DAY_MS - 1) });
  assert.equal(before.ok, true);
  assert.deepEqual(before.expired, []);
  assert.equal(repo.getRecord('expires-at').state, 'provisional');
  assert.equal(repo.getRecord('expires-at').curiosityState, 'fresh');
  assert.equal(recordAudits(repo, 'expires-at').length, 0);

  const at = decay.run({ now: isoAt(deadlineMs - T0_MS) });
  assert.deepEqual(at.expired, ['expires-at']);
  const row = repo.getRecord('expires-at');
  assert.equal(row.state, 'expired');
  assert.equal(row.curiosityState, 'fresh');
  assert.equal(row.downgradedAt, null);
  assert.equal(row.updatedAt, isoAt(10 * DAY_MS));
  assert.equal(row.confidence, 0.44);
  assert.equal(row.lastTouchedAt, T0);
  assert.equal(recordAudits(repo, 'expires-at').length, 1);
});

test('expiry via validTo is inclusive; expiry wins over an over-age curiosity downgrade', (t) => {
  const repo = tempRepo(t).repo;
  const now = isoAt(40 * DAY_MS);
  addCuriosity(repo, 'valid-to-due', {
    validTo: now,
    state: 'active',
    importance: 0.95,
    lastTouchedAt: T0,
  });
  addCuriosity(repo, 'expires-at-due', {
    expiresAt: now,
    state: 'provisional',
    lastTouchedAt: T0,
  });
  addCuriosity(repo, 'no-deadline', { lastTouchedAt: T0 });

  const result = makeDecay(repo).run({ now });
  assert.equal(result.ok, true);
  assert.equal(result.scanned, 3);
  assert.deepEqual([...result.expired].sort(), ['expires-at-due', 'valid-to-due']);
  assert.deepEqual(result.dormant, ['no-deadline']);
  assert.deepEqual(result.cooled, []);
  for (const id of ['valid-to-due', 'expires-at-due']) {
    const row = repo.getRecord(id);
    assert.equal(row.state, 'expired');
    assert.equal(row.curiosityState, 'fresh');
    assert.equal(row.downgradedAt, null);
    assert.equal(row.updatedAt, now);
  }
  assert.equal(repo.getRecord('no-deadline').curiosityState, 'dormant');
});

// ---------------------------------------------------------------------------
// What a transition may and may not change
// ---------------------------------------------------------------------------

test('decay leaves confidence, evidence, wording, strengths, touch fields and lastTouchedAt intact', (t) => {
  const repo = tempRepo(t).repo;
  addCuriosity(repo, 'evidence-cool', {
    confidence: 0.77,
    importance: 0.2,
    storageStrength: 0.66,
    retrievalStrength: 0.88,
    state: 'active',
    touchCount: 3,
    touchKinds: ['explore', 'self_recall'],
    downgradedAt: null,
    lastTouchedAt: T0,
  });
  const evidenceId = linkEvidence(repo, 'evidence-cool');
  const evidenceBefore = repo.listEvidenceForRecord('evidence-cool');
  const auditBefore = recordAudits(repo, 'evidence-cool').length;

  const now = isoAt(40 * DAY_MS);
  const result = makeDecay(repo).run({ now });
  assert.deepEqual(result.dormant, ['evidence-cool']);

  const row = repo.getRecordWithEvidence('evidence-cool');
  assert.equal(row.curiosityState, 'dormant');
  assert.equal(row.state, 'active');
  assert.equal(row.confidence, 0.77);
  assert.equal(row.importance, 0.2);
  assert.equal(row.storageStrength, 0.66);
  assert.equal(row.retrievalStrength, 0.88);
  assert.equal(row.lastTouchedAt, T0);
  assert.equal(row.touchCount, 3);
  assert.deepEqual(row.touchKinds, ['explore', 'self_recall']);
  assert.equal(row.gist, 'gist for evidence-cool');
  assert.equal(row.herWords, 'her words for evidence-cool');
  assert.deepEqual(row.evidenceIds, [evidenceId]);
  assert.deepEqual(repo.listEvidenceForRecord('evidence-cool'), evidenceBefore);
  assert.equal(row.downgradedAt, now);
  assert.equal(row.updatedAt, now);
  assert.equal(recordAudits(repo, 'evidence-cool').length, auditBefore + 1);
  assert.equal(repo.findRecords({ entry: 'curiosity' }).length, 1, 'no record is deleted');
});

test('expiry changes only state/updatedAt: confidence, evidence, touch clock and wording remain', (t) => {
  const repo = tempRepo(t).repo;
  const now = isoAt(40 * DAY_MS);
  addCuriosity(repo, 'evidence-expire', {
    confidence: 0.66,
    importance: 0.2,
    storageStrength: 0.55,
    retrievalStrength: 0.77,
    state: 'active',
    expiresAt: now,
    touchCount: 2,
    touchKinds: ['explore'],
    lastTouchedAt: T0,
  });
  const evidenceId = linkEvidence(repo, 'evidence-expire');
  const evidenceBefore = repo.listEvidenceForRecord('evidence-expire');

  const result = makeDecay(repo).run({ now });
  assert.deepEqual(result.expired, ['evidence-expire']);
  const row = repo.getRecordWithEvidence('evidence-expire');
  assert.equal(row.state, 'expired');
  assert.equal(row.curiosityState, 'fresh');
  assert.equal(row.confidence, 0.66);
  assert.equal(row.importance, 0.2);
  assert.equal(row.storageStrength, 0.55);
  assert.equal(row.retrievalStrength, 0.77);
  assert.equal(row.lastTouchedAt, T0);
  assert.equal(row.touchCount, 2);
  assert.deepEqual(row.touchKinds, ['explore']);
  assert.equal(row.gist, 'gist for evidence-expire');
  assert.equal(row.herWords, 'her words for evidence-expire');
  assert.equal(row.downgradedAt, null);
  assert.equal(row.updatedAt, now);
  assert.deepEqual(row.evidenceIds, [evidenceId]);
  assert.deepEqual(repo.listEvidenceForRecord('evidence-expire'), evidenceBefore);
});

// ---------------------------------------------------------------------------
// Idempotency and persistence
// ---------------------------------------------------------------------------

test('same-window run replays and writes no extra audit; a later no-op scan writes nothing', (t) => {
  const repo = tempRepo(t).repo;
  addCuriosity(repo, 'idem', { lastTouchedAt: T0 });
  const decay = makeDecay(repo);
  const now = isoAt(40 * DAY_MS);

  const first = decay.run({ now });
  assert.equal(first.replayed, false);
  assert.deepEqual(first.dormant, ['idem']);
  assert.equal(recordAudits(repo, 'idem').length, 1);
  const afterFirst = repo.getRecord('idem');

  const second = decay.run({ now });
  assert.equal(second.ok, true);
  assert.equal(second.replayed, true);
  assert.deepEqual(second.dormant, ['idem']);
  assert.equal(second.scanned, 1);
  assert.equal(recordAudits(repo, 'idem').length, 1);
  assert.deepEqual(repo.getRecord('idem'), afterFirst);
  assert.equal(repo.getRecord('idem').lastTouchedAt, T0);

  const later = decay.run({ now: isoAt(40 * DAY_MS + 1) });
  assert.equal(later.replayed, false);
  assert.deepEqual(later.cooled, []);
  assert.deepEqual(later.dormant, []);
  assert.deepEqual(later.expired, []);
  assert.equal(recordAudits(repo, 'idem').length, 1);
  assert.deepEqual(repo.getRecord('idem'), afterFirst);
});

test('explicit opKey: same key+payload replays; same key with a different now is STALE', (t) => {
  const repo = tempRepo(t).repo;
  addCuriosity(repo, 'opkey', { lastTouchedAt: T0 });
  const decay = makeDecay(repo);
  const now = isoAt(40 * DAY_MS);
  const opKey = 'explicit-decay-op-1';

  const first = decay.run({ now, opKey });
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);
  assert.deepEqual(first.dormant, ['opkey']);
  const audits = recordAudits(repo, 'opkey').length;
  assert.equal(audits, 1);

  const replay = decay.run({ now, opKey });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.dormant, ['opkey']);
  assert.equal(recordAudits(repo, 'opkey').length, audits);

  const conflict = decay.run({ now: isoAt(41 * DAY_MS), opKey });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'STALE');
  assert.equal(conflict.replayed, false);
  assert.equal(recordAudits(repo, 'opkey').length, audits);

  const invalid = decay.run({ now, opKey: '   ' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'INVALID');
});

test('restart persistence: decayed state and the opKey receipt survive close/reopen without drift', (t) => {
  const harness = tempRepo(t);
  let repo = harness.repo;
  addCuriosity(repo, 'restart', { lastTouchedAt: T0, confidence: 0.42 });
  let decay = makeDecay(repo);
  const coolingNow = isoAt(14 * DAY_MS);
  const first = decay.run({ now: coolingNow });
  assert.deepEqual(first.cooled, ['restart']);
  assert.equal(recordAudits(repo, 'restart').length, 1);

  decay = null;
  repo = harness.reopen();
  assert.equal(repo.getRecord('restart').curiosityState, 'cooling');
  assert.equal(repo.getRecord('restart').lastTouchedAt, T0);
  decay = makeDecay(repo);

  const replay = decay.run({ now: coolingNow });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.cooled, ['restart']);
  assert.equal(recordAudits(repo, 'restart').length, 1);

  const dormantNow = isoAt(28 * DAY_MS);
  const second = decay.run({ now: dormantNow });
  assert.deepEqual(second.dormant, ['restart']);
  assert.equal(recordAudits(repo, 'restart').length, 2);

  repo.close();
  repo = harness.reopen();
  const row = repo.getRecord('restart');
  assert.equal(row.curiosityState, 'dormant');
  assert.equal(row.lastTouchedAt, T0);
  assert.equal(row.confidence, 0.42);
  assert.equal(row.downgradedAt, dormantNow);
  assert.equal(recordAudits(repo, 'restart').length, 2);
});

test('tick(now) / run(now) shortcuts and run({now}) all drive the same scheduler', (t) => {
  const repo = tempRepo(t).repo;
  addCuriosity(repo, 'tick-a', { lastTouchedAt: T0 });
  addCuriosity(repo, 'tick-b', { lastTouchedAt: T0 });
  const decay = makeDecay(repo);

  const ticked = decay.tick(isoAt(14 * DAY_MS));
  assert.equal(ticked.ok, true);
  assert.deepEqual([...ticked.cooled].sort(), ['tick-a', 'tick-b']);

  const tickedAt28 = decay.tick({ now: isoAt(28 * DAY_MS) });
  assert.deepEqual([...tickedAt28.dormant].sort(), ['tick-a', 'tick-b']);

  addCuriosity(repo, 'tick-c', { lastTouchedAt: T0 });
  const viaRunTime = decay.run(isoAt(28 * DAY_MS + 1));
  assert.deepEqual(viaRunTime.dormant, ['tick-c']);
});

// ---------------------------------------------------------------------------
// Per-record validation isolation and no-op idempotency receipt hygiene
// ---------------------------------------------------------------------------

test('a bad expiry is isolated: skipped/audited while a healthy fresh record still decays', (t) => {
  const repo = tempRepo(t).repo;
  addCuriosity(repo, 'bad-expiry', {
    lastTouchedAt: T0,
    expiresAt: 'not-a-timestamp',
  });
  addCuriosity(repo, 'healthy-fresh', { lastTouchedAt: T0 });
  const decay = makeDecay(repo);
  const now = isoAt(40 * DAY_MS);

  const result = decay.run({ now });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.scanned, 2);
  assert.deepEqual(result.dormant, ['healthy-fresh']);
  assert.deepEqual(result.cooled, []);
  assert.deepEqual(result.skipped, ['bad-expiry']);
  assert.deepEqual(result.errors, [{
    recordId: 'bad-expiry',
    code: 'INVALID',
    field: 'expiresAt',
  }]);

  const bad = repo.getRecord('bad-expiry');
  assert.equal(bad.state, 'provisional');
  assert.equal(bad.curiosityState, 'fresh');
  assert.equal(bad.updatedAt, T0);
  assert.equal(bad.lastTouchedAt, T0);
  assert.equal(repo.getRecord('healthy-fresh').curiosityState, 'dormant');
  assert.equal(recordAudits(repo, 'healthy-fresh').length, 1);

  const skipAudits = repo.findAudits({
    objectType: 'am_record',
    objectId: 'bad-expiry',
    action: CURIOSITY_DECAY_AUDIT.SKIPPED,
  });
  assert.equal(skipAudits.length, 1);
  assert.equal(skipAudits[0].afterHash, null);
  assert.equal(skipAudits[0].note, 'field=expiresAt;code=INVALID');
  assert.equal(skipAudits[0].beforeHash.length, 64);

  // Same window replays the exact receipt (including errors), no new audit.
  const replay = decay.run({ now });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.skipped, ['bad-expiry']);
  assert.deepEqual(replay.errors, result.errors);
  assert.equal(repo.findAudits({
    objectType: 'am_record',
    objectId: 'bad-expiry',
    action: CURIOSITY_DECAY_AUDIT.SKIPPED,
  }).length, 1);

  // A later no-op scan does not duplicate the skip audit for the unchanged
  // bad record and does not keep growing the idempotency ledger.
  const later = decay.run({ now: isoAt(40 * DAY_MS + 1) });
  assert.equal(later.ok, true);
  assert.deepEqual(later.cooled, []);
  assert.deepEqual(later.skipped, ['bad-expiry']);
  assert.equal(repo.findAudits({
    objectType: 'am_record',
    objectId: 'bad-expiry',
    action: CURIOSITY_DECAY_AUDIT.SKIPPED,
  }).length, 1);
});

test('invalid validTo and invalid lastTouchedAt are skipped per record; healthy rows continue', (t) => {
  const repo = tempRepo(t).repo;
  addCuriosity(repo, 'bad-valid-to', {
    lastTouchedAt: T0,
    validTo: 'definitely-not-a-time',
  });
  addCuriosity(repo, 'bad-last-touched', { lastTouchedAt: 'nope' });
  addCuriosity(repo, 'healthy-20d', { lastTouchedAt: isoAt(20 * DAY_MS) });

  const result = makeDecay(repo).run({ now: isoAt(40 * DAY_MS) });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.cooled, ['healthy-20d']);
  assert.deepEqual([...result.skipped].sort(), ['bad-last-touched', 'bad-valid-to']);
  assert.deepEqual(
    [...result.errors].sort((a, b) => a.recordId.localeCompare(b.recordId)),
    [
      { recordId: 'bad-last-touched', code: 'INVALID', field: 'lastTouchedAt' },
      { recordId: 'bad-valid-to', code: 'INVALID', field: 'validTo' },
    ],
  );
  assert.equal(repo.getRecord('bad-valid-to').curiosityState, 'fresh');
  assert.equal(repo.getRecord('bad-last-touched').curiosityState, 'fresh');
  assert.equal(repo.getRecord('healthy-20d').curiosityState, 'cooling');
  assert.equal(recordAudits(repo, 'bad-valid-to').length, 1);
  assert.equal(recordAudits(repo, 'bad-last-touched').length, 1);
});

test('no-op scans do not add am_idempotency rows; a real change records one receipt and replays', (t) => {
  const harness = tempRepo(t);
  const repo = harness.repo;
  addCuriosity(repo, 'noop-idem', { lastTouchedAt: T0 });
  const decay = makeDecay(repo);
  assert.equal(countIdempotencyRows(harness.file), 0);

  for (const days of [1, 2, 5]) {
    const noop = decay.run({ now: isoAt(days * DAY_MS) });
    assert.equal(noop.ok, true);
    assert.equal(noop.replayed, false);
    assert.deepEqual(noop.cooled, []);
    assert.deepEqual(noop.dormant, []);
    assert.equal(countIdempotencyRows(harness.file), 0, `no-op at day ${days} wrote no receipt`);
  }

  // Explicit no-op opKey also leaves no idempotency placeholder/receipt.
  const explicitNoop = decay.run({ now: isoAt(6 * DAY_MS), opKey: 'noop-explicit-1' });
  assert.equal(explicitNoop.ok, true);
  assert.equal(repo.getIdempotency('noop-explicit-1'), null);
  assert.equal(countIdempotencyRows(harness.file), 0);

  const changed = decay.run({ now: isoAt(14 * DAY_MS) });
  assert.equal(changed.ok, true);
  assert.equal(changed.replayed, false);
  assert.deepEqual(changed.cooled, ['noop-idem']);
  assert.equal(countIdempotencyRows(harness.file), 1);
  assert.equal(recordAudits(repo, 'noop-idem').length, 1);

  const replay = decay.run({ now: isoAt(14 * DAY_MS) });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.cooled, ['noop-idem']);
  assert.equal(countIdempotencyRows(harness.file), 1);
  assert.equal(recordAudits(repo, 'noop-idem').length, 1);

  const lateNoop = decay.run({ now: isoAt(15 * DAY_MS) });
  assert.equal(lateNoop.replayed, false);
  assert.deepEqual(lateNoop.cooled, []);
  assert.deepEqual(lateNoop.dormant, []);
  assert.equal(countIdempotencyRows(harness.file), 1, 'a later no-op adds no receipt');
  assert.equal(recordAudits(repo, 'noop-idem').length, 1);
});

// ---------------------------------------------------------------------------
// Provider maintenance entry (gated, caller-supplied now, no timer)
// ---------------------------------------------------------------------------

test('provider maintenance: handle.internal.maintenance.runDecay(now) and provider.runMaintenance work through the Session Gate', (t) => {
  const repo = tempRepo(t).repo;
  addCuriosity(repo, 'maint-a', { lastTouchedAt: T0 });
  addCuriosity(repo, 'maint-b', { importance: 0.9, lastTouchedAt: T0 });

  let seq = 0;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => T0,
    newId: (prefix) => `${prefix}_maint_${++seq}`,
    recallPort: INERT_RECALL_PORT,
  });
  t.after(() => provider.close());
  const { descriptor } = makeDescriptor();
  const handle = provider.registerConsumer(descriptor);
  const bound = handle.bindSession('desk-1', { channelId: OWNER_DESK });
  assert.equal(bound.ok, true);
  assert.equal(typeof handle.internal.maintenance.runDecay, 'function');
  assert.equal(typeof provider.runMaintenance, 'function');

  const now = isoAt(40 * DAY_MS);
  const viaHandle = handle.internal.maintenance.runDecay(now);
  assert.equal(viaHandle.ok, true, JSON.stringify(viaHandle));
  assert.deepEqual(viaHandle.dormant, ['maint-a']);
  assert.deepEqual(viaHandle.cooled, ['maint-b']);
  assert.equal(repo.getRecord('maint-a').curiosityState, 'dormant');
  assert.equal(repo.getRecord('maint-b').curiosityState, 'cooling');

  addCuriosity(repo, 'maint-c', { lastTouchedAt: isoAt(40 * DAY_MS - 14 * DAY_MS) });
  const viaProvider = provider.runMaintenance({ now: isoAt(40 * DAY_MS + 1) });
  assert.equal(viaProvider.ok, true, JSON.stringify(viaProvider));
  assert.deepEqual(viaProvider.cooled, ['maint-c']);
  assert.equal(repo.getRecord('maint-c').curiosityState, 'cooling');
});

test('maintenance inherits authorization: not bound, disabled, paused or globally paused refuses with no writes', (t) => {
  const repo = tempRepo(t).repo;
  addCuriosity(repo, 'gate-maint', { lastTouchedAt: T0 });
  let seq = 0;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => T0,
    newId: (prefix) => `${prefix}_gate_${++seq}`,
    recallPort: INERT_RECALL_PORT,
  });
  t.after(() => provider.close());
  const { descriptor, flags } = makeDescriptor();
  const handle = provider.registerConsumer(descriptor);
  const now = isoAt(40 * DAY_MS);

  const unbound = handle.internal.maintenance.runDecay(now);
  assert.equal(unbound.ok, false);
  assert.equal(unbound.code, 'NOT_OWNER');
  assert.equal(repo.getRecord('gate-maint').curiosityState, 'fresh');
  assert.equal(recordAudits(repo, 'gate-maint').length, 0);

  const bound = handle.bindSession('desk-1', { channelId: OWNER_DESK });
  assert.equal(bound.ok, true);

  flags.enabled = false;
  const disabled = handle.internal.maintenance.runDecay(now);
  assert.equal(disabled.ok, false);
  assert.equal(disabled.code, 'NOT_OWNER');

  flags.enabled = true;
  flags.paused = true;
  const paused = handle.internal.maintenance.runDecay(now);
  assert.equal(paused.ok, false);
  assert.equal(paused.code, 'NOT_OWNER');

  flags.paused = false;
  repo.setMeta('control.global_paused', '1');
  const globallyPaused = handle.internal.maintenance.runDecay(now);
  assert.equal(globallyPaused.ok, false);
  assert.equal(globallyPaused.code, 'NOT_OWNER');
  repo.setMeta('control.global_paused', '0');

  assert.equal(repo.getRecord('gate-maint').curiosityState, 'fresh');
  assert.equal(recordAudits(repo, 'gate-maint').length, 0);

  const allowed = handle.internal.maintenance.runDecay({ now, sessionId: 'desk-1' });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.deepEqual(allowed.dormant, ['gate-maint']);
  assert.equal(repo.getRecord('gate-maint').curiosityState, 'dormant');
  assert.equal(recordAudits(repo, 'gate-maint').length, 1);
});
