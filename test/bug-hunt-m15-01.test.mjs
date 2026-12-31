// Independent bug-hunt repros for M15-01 curiosity_decay.
//
// M15-BH1 / M15-BH2 keep guarding the per-record isolation fixed after the
// first hunt (see design/m15-01-bughunt.md): one malformed time field must
// never make every decay scan return INVALID and roll back the whole sweep.
//
// M15-BH-OBS now guards the follow-up fix: no-op scans must not grow the
// am_idempotency ledger one row per distinct `now`.
//
// M15-BH-CHECK is a passing regression guard: provider maintenance cannot be
// widened through request fields, writes no touch row, and leaks no body text.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MEMORY_PROTOCOL_SNAPSHOT,
  MEMORY_VERSION_SNAPSHOT,
} from '../src/contract/contract-shape.mjs';
import { DAY_MS } from '../src/core/constants.mjs';
import { newCuriosityRecord } from '../src/core/lifecycle.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { createCuriosityDecay } from '../src/services/curiosity-decay.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { openDb } from '../src/storage/sqlite.mjs';

const T0 = '2027-01-01T00:00:00.000Z';
const T0_MS = Date.parse(T0);
const OWNER_DESK = 'owner:desk';

function isoAt(ms) {
  return new Date(T0_MS + ms).toISOString();
}

// `:memory:` keeps this rule test write-free (isolation.test.mjs only allows
// the four listed integration files to create temp SQLite files). Each test
// opens its own private in-memory database.
function memoryRepo(t) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => T0 });
  t.after(() => {
    try {
      repo.close();
    } catch {
      // already closed
    }
  });
  return { repo, db };
}

function addCuriosity(repo, id, overrides = {}) {
  const record = newCuriosityRecord({
    id,
    now: T0,
    gist: `gist for ${id}`,
    herWords: `her words for ${id}`,
    lastTouchedAt: T0,
    ...overrides,
  });
  delete record.evidenceIds;
  return repo.insertRecord(record);
}

function auditCount(repo, id) {
  return repo.findAudits({ objectType: 'am_record', objectId: id }).length;
}

// ---------------------------------------------------------------------------
// M15-BH1 — one invalid expiresAt aborts the whole sweep (FAILS today)
// ---------------------------------------------------------------------------

test('M15-BH1: an invalid expiresAt on one row must not block healthy rows from decaying', (t) => {
  const { repo } = memoryRepo(t);
  addCuriosity(repo, 'healthy', { lastTouchedAt: T0 });
  // am_record.expires_at is an unchecked TEXT column; imported/legacy data
  // may hold a non-ISO string. The scheduler is the only reader that throws on it.
  addCuriosity(repo, 'bad-expiry', { lastTouchedAt: T0, expiresAt: 'not-a-date' });

  const decay = createCuriosityDecay({ repository: repo });
  const now = isoAt(40 * DAY_MS);
  const result = decay.run({ now });

  assert.equal(
    result.ok,
    true,
    `one malformed expiresAt aborted the whole scan: ${JSON.stringify(result)}`,
  );
  assert.equal(repo.getRecord('healthy').curiosityState, 'dormant');
  assert.equal(auditCount(repo, 'healthy'), 1);

  // and the poisoned window must not remain poisoned for later scans
  const later = decay.run({ now: isoAt(41 * DAY_MS) });
  assert.equal(later.ok, true, `later scan still poisoned: ${JSON.stringify(later)}`);
});

// ---------------------------------------------------------------------------
// M15-BH2 — whitespace validTo and malformed lastTouchedAt likewise poison all
// ---------------------------------------------------------------------------

test('M15-BH2: an invalid validTo or lastTouchedAt must not poison every other row', (t) => {
  const { repo } = memoryRepo(t);
  addCuriosity(repo, 'healthy-validto', { lastTouchedAt: T0 });
  addCuriosity(repo, 'bad-validto', { lastTouchedAt: T0, validTo: '   ' });
  addCuriosity(repo, 'healthy-last', { lastTouchedAt: T0 });
  // Date-time without a zone is rejected by toEpochMs (space instead of T/Z).
  addCuriosity(repo, 'bad-last', { lastTouchedAt: '2027-01-01 00:00:00' });

  const result = createCuriosityDecay({ repository: repo }).run({ now: isoAt(40 * DAY_MS) });
  assert.equal(
    result.ok,
    true,
    `bad validTo/lastTouchedAt aborted every row: ${JSON.stringify(result)}`,
  );
  assert.equal(repo.getRecord('healthy-validto').curiosityState, 'dormant');
  assert.equal(repo.getRecord('healthy-last').curiosityState, 'dormant');
});

// ---------------------------------------------------------------------------
// M15-BH-OBS — characterization, low severity observation
// ---------------------------------------------------------------------------

test('M15-BH-OBS: no-op scans leave am_idempotency and audit counts flat', (t) => {
  const { repo, db } = memoryRepo(t);
  addCuriosity(repo, 'obs', { importance: 0.9, lastTouchedAt: T0 });
  const decay = createCuriosityDecay({ repository: repo });
  assert.equal(decay.run({ now: isoAt(14 * DAY_MS) }).ok, true);

  const idemBefore = db.prepare('SELECT COUNT(*) AS c FROM am_idempotency').get().c;
  const auditBefore = db.prepare('SELECT COUNT(*) AS c FROM am_audit').get().c;
  for (let i = 0; i < 100; i += 1) {
    assert.equal(decay.run({ now: isoAt(15 * DAY_MS + i * 60_000) }).ok, true);
  }
  const idemAfter = db.prepare('SELECT COUNT(*) AS c FROM am_idempotency').get().c;
  const auditAfter = db.prepare('SELECT COUNT(*) AS c FROM am_audit').get().c;
  assert.equal(idemAfter, idemBefore, 'no state transition -> no idempotency receipt');
  assert.equal(auditAfter, auditBefore, 'no state transition -> no audit row');
});

// ---------------------------------------------------------------------------
// M15-BH-CHECK — passing guard for the authorization/no-touch questions
// ---------------------------------------------------------------------------

function makeDescriptor(flags) {
  return {
    protocol: MEMORY_PROTOCOL_SNAPSHOT,
    versionRange: MEMORY_VERSION_SNAPSHOT,
    id: 'dsh-fish:m15-bh-check',
    label: 'm15 bug hunt check descriptor',
    version: '1.0.0',
    ownerId: 'm15-bh-owner',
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
}

const INERT_RECALL_PORT = Object.freeze({
  recall: () => ({ ok: true, hits: [], gaps: [], files: [], errors: [] }),
  read: () => null,
});

test('M15-BH-CHECK: maintenance cannot widen scope, disable floor, touch rows, or leak body', (t) => {
  const { repo, db } = memoryRepo(t);
  addCuriosity(repo, 'desk-normal', { lastTouchedAt: T0 });
  addCuriosity(repo, 'desk-high', { lastTouchedAt: T0, importance: 0.95 });
  addCuriosity(repo, 'shared-target', { lastTouchedAt: T0, scope: 'shared' });

  const flags = { enabled: true, paused: false };
  let seq = 0;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => T0,
    newId: (prefix) => `${prefix}_bh_${++seq}`,
    recallPort: INERT_RECALL_PORT,
  });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(makeDescriptor(flags));
  assert.equal(handle.bindSession('desk-1', { channelId: OWNER_DESK }).ok, true);

  const result = handle.internal.maintenance.runDecay({
    now: isoAt(40 * DAY_MS),
    // A caller asking to widen scope and turn the floor off must be ignored:
    // provider maintenance is owner:desk only and keeps its own floor policy.
    scope: '*',
    coolingFloorEnabled: false,
    coolingFloorThreshold: null,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.cooled, ['desk-high']);
  assert.deepEqual(result.dormant, ['desk-normal']);
  assert.equal(repo.getRecord('shared-target').curiosityState, 'fresh');
  assert.equal(repo.getRecord('desk-high').curiosityState, 'cooling');
  assert.equal(repo.getRecord('desk-normal').lastTouchedAt, T0);
  assert.ok(!JSON.stringify(result).includes('her words for'));

  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM am_touch').get().c, 0);

  assert.equal(handle.releaseSession('desk-1').released, true);
  const denied = handle.internal.maintenance.runDecay(isoAt(41 * DAY_MS));
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'NOT_OWNER');
});
