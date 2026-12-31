/**
 * M2-02 — transfer six-step chain (provider / handle wiring).
 *
 * Real Repository on a temporary SQLite file + real createAssociativeMemoryProvider
 * handle. Covers the full chain, per-step failures + retries, a resume after
 * restart (journal in am_meta), rollback, tombstone + unknown-field survival,
 * forgotten-not-revived, and the owner-confirmation boundary (Session Gate
 * context OR the owner-confirmed descriptor.transferStatus receipt).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { POLICY_VERSION } from '../src/core/constants.mjs';
import { newCuriosityRecord } from '../src/core/lifecycle.mjs';
import { createAssociativeMemoryProvider, PROVIDER_ID } from '../src/provider/associative-memory-provider.mjs';
import {
  createTransferService,
  transferSnapshotHash,
  TRANSFER_PHASES,
} from '../src/services/transfer-service.mjs';
import { Repository } from '../src/storage/repository.mjs';

const T0 = '2027-06-01T12:00:00.000Z';
const T_FUTURE = '2027-08-01T00:00:00.000Z';
const OWNER_ID = 'transfer-owner';
const OWNER_DESK = 'owner:desk';
const SESSION = 'desk-transfer-1';
const SESSION2 = 'desk-transfer-2';
const TX = 'tx-transfer-0001';

let seq = 0;
const nextId = (prefix = 'id') => `${prefix}_transfer_${++seq}`;

function scope(extra = {}) {
  return { sessionId: SESSION, context: { channelId: OWNER_DESK }, ...extra };
}

/** The fish contract surface throws on a failed step (fish ignores ok:false). */
function transferFailure(fn) {
  try {
    fn();
  } catch (error) {
    assert.equal(error.name, 'AssociativeMemoryTransferError');
    return error;
  }
  assert.fail('expected the fish transfer contract step to throw');
}

function makeDescriptor(flags, receiptRef, spies) {
  const ledger = [
    { id: SESSION, channelId: OWNER_DESK, context: { channelId: OWNER_DESK } },
    { id: SESSION2, channelId: OWNER_DESK, context: { channelId: OWNER_DESK } },
  ];
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:transfer-wiring',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: OWNER_ID,
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => flags.enabled,
    isPaused: () => flags.paused,
    setEnabled: (value) => {
      spies.setEnabled += 1;
      flags.enabled = Boolean(value);
      return Promise.resolve();
    },
    ownsSession: (id) => id === SESSION || id === SESSION2,
    sessions: () => ledger.map((row) => ({ ...row })),
    requestConnection: () => {
      spies.requestConnection += 1;
      return { ok: true, pending: true, requestId: 'r-transfer' };
    },
    transferStatus: () => receiptRef.current,
    sessionContext: () => ({ channelId: OWNER_DESK }),
    beforeMemoryStep: () => ({ channelId: OWNER_DESK }),
    contextForStep: (payload) => ({
      channelId: OWNER_DESK,
      projection: payload?.projection ?? null,
    }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
}

function makeWorld(t, options = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fm-transfer-wiring-'));
  const backupDir = path.join(dir, 'transfer-backups');
  const clock = { now: options.start ?? T0 };
  const repo = new Repository(path.join(dir, 'fish.sqlite'), { now: () => clock.now });
  t.after(() => {
    try {
      repo.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const flags = { enabled: true, paused: false };
  const receiptRef = options.receiptRef ?? { current: options.receipt ?? null };
  const spies = { setEnabled: 0, requestConnection: 0 };
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => clock.now,
    newId: (prefix) => `${prefix}_t${++seq}`,
    transferBackupDirectory: backupDir,
  });
  t.after(() => provider.close());
  const handle = provider.registerConsumer(makeDescriptor(flags, receiptRef, spies));
  const bound = handle.bindSession(SESSION, { channelId: OWNER_DESK });
  assert.equal(bound.ok, true, JSON.stringify(bound));
  return { dir, backupDir, repo, clock, flags, receiptRef, spies, provider, handle };
}

function addRecord(repo, overrides = {}) {
  const id = overrides.id ?? nextId('rec');
  const record = newCuriosityRecord({
    id,
    now: T0,
    gist: `渡鸦 记住 人脸 ${id}`,
    herWords: `原话 ${id}`,
    ...overrides,
  });
  delete record.evidenceIds;
  repo.insertRecord(record);
  return id;
}

function addQuestionChain(repo) {
  const n = ++seq;
  const interestId = `int_t_${n}`;
  const questionId = `q_t_${n}`;
  const inquiryId = `inq_t_${n}`;
  repo.insertInterest({
    id: interestId,
    herWords: `问题原话 ${n}`,
    whyInteresting: '想弄明白',
    state: 'open',
    seenAt: T0,
    createdAt: T0,
    updatedAt: T0,
  });
  repo.insertQuestion({
    id: questionId,
    interestId,
    text: `渡鸦能记多久 ${n}？`,
    herWords: `问题原话 ${n}`,
    gap: { known: [], missing: '能记多久', guesses: [] },
    whyNow: '此刻想问',
    origin: 'conversation',
    createdAt: T0,
    updatedAt: T0,
  });
  repo.insertInquiry({
    id: inquiryId,
    questionId,
    trigger: 'manual',
    state: 'done',
    policyVersion: POLICY_VERSION,
    startedAt: T0,
    createdAt: T0,
    updatedAt: T0,
  });
  return { interestId, questionId, inquiryId };
}

function addEvidence(repo, { questionId, inquiryId }) {
  const evidenceId = nextId('ev');
  repo.insertEvidence({
    id: evidenceId,
    questionId,
    inquiryId,
    kind: 'said',
    quote: `逐字证据 ${evidenceId}`,
    accessedAt: T0,
    verification: 'attested_by_her',
    credibility: 0.5,
    state: 'active',
    createdAt: T0,
    updatedAt: T0,
  });
  return evidenceId;
}

function addAnchor(repo) {
  const id = nextId('anchor');
  repo.insertRecord({
    id,
    kind: 'episodic',
    entry: 'anchor',
    domain: 'self',
    gist: `anchor gist ${id}`,
    herWords: `anchor 原话 ${id}`,
    anchorKind: 'commitment',
    anchorSourceRef: `anchor-source:${id}`,
    ownerConfirmed: true,
    reviewAt: T_FUTURE,
    confidence: 0.9,
    importance: 0.9,
    state: 'active',
    validFrom: T0,
    validTo: null,
    expiresAt: null,
    scope: OWNER_DESK,
    lastTouchedAt: T0,
    touchCount: 0,
    touchKinds: [],
    curiosityState: 'fresh',
    policyVersion: POLICY_VERSION,
    createdAt: T0,
    updatedAt: T0,
  });
  return id;
}

function addEdge(repo, fromRecordId, toRecordId) {
  const id = nextId('edge');
  repo.insertAssociationEdge({
    id,
    fromRecordId,
    toRecordId,
    relation: 'thematic',
    why: '两条记忆讲的是同一件事',
    strength: 0.6,
    coActivationCount: 2,
    lastActivatedAt: T0,
    createdAt: T0,
    updatedAt: T0,
  });
  return id;
}

/**
 * A universe that exercises the fields the snapshot must preserve:
 * provenance/evidence, scope, anchor, curiosity/touch, supersede, a
 * contradiction, an association edge, an encounter, DNM, a forgotten row +
 * tombstone, and an unknown am_record column.
 */
function seedUniverse(repo) {
  const q = addQuestionChain(repo);
  const keep = addRecord(repo, {
    fromQuestionId: q.questionId,
    state: 'active',
    confidence: 0.5,
    curiosityState: 'cooling',
    touchCount: 2,
    touchKinds: ['explore'],
    importance: 0.6,
  });
  const ev = addEvidence(repo, { questionId: q.questionId, inquiryId: q.inquiryId });
  repo.linkRecordEvidence(keep, ev);
  repo.insertAppraisal({
    id: nextId('appraisal'),
    questionId: q.questionId,
    inquiryId: q.inquiryId,
    recordId: keep,
    at: T0,
    herWords: '原来渡鸦记得住',
    curious: true,
    resolved: false,
    scores: { useful: 0.7 },
    decision: 'commit',
    candidate: { kind: 'semantic', gist: '渡鸦能记住人脸' },
    confidenceAfter: 0.5,
    source: 'her-self-report',
    createdAt: T0,
    updatedAt: T0,
  });
  repo.insertTouch({
    id: nextId('touch'),
    recordId: keep,
    questionId: q.questionId,
    inquiryId: q.inquiryId,
    evidenceId: ev,
    via: 'explore',
    success: true,
    attestation: 'instrumented',
    at: T0,
    opKey: `touch-op-${++seq}`,
    sourceRef: 'test:explore',
    createdAt: T0,
    updatedAt: T0,
  });

  const other = addRecord(repo, { state: 'provisional' });
  addEdge(repo, keep, other);

  const anchor = addAnchor(repo);
  const forgotten = addRecord(repo, { state: 'provisional' });
  repo.updateRecord(forgotten, { state: 'forgotten', gist: '', herWords: null, updatedAt: T0 });
  repo.insertTombstone({ recordId: forgotten, action: 'forget', at: T0, reasonHash: null });

  const d1 = addRecord(repo, { state: 'disputed' });
  const d2 = addRecord(repo, { state: 'disputed' });
  repo.insertContradiction({
    id: nextId('contra'),
    questionId: null,
    state: 'open',
    resolution: null,
    followUpQuestionId: null,
    detectedAt: T0,
    recordIds: [d1, d2],
    evidenceIds: [ev],
    createdAt: T0,
    updatedAt: T0,
  });

  repo.insertEncounter({
    id: nextId('enc'),
    sourceKind: 'world_look',
    sourceRef: 'test:world',
    occurredAt: T0,
    observedCue: '看见一只渡鸦',
    contextSnippet: '窗外',
    entityKeys: ['乌鸦'],
    noveltySignal: { unfamiliarity: 0.2 },
    state: 'noticed',
    ttlAt: T_FUTURE,
    createdAt: T0,
    updatedAt: T0,
  });
  repo.insertDoNotMention({
    id: nextId('dnm'),
    scope: OWNER_DESK,
    target: { kind: 'term', ref: '禁词' },
    source: 'owner',
    createdAt: T0,
    expiresAt: null,
    state: 'active',
    revokedAt: null,
    updatedAt: T0,
  });
  repo.setMeta('custom.marker', 'keep-me');

  // An unknown canonical column added after the schema: SELECT * must carry it
  // in the snapshot tables and restore it verbatim.
  const db = repo.getRawConnection();
  db.exec('ALTER TABLE am_record ADD COLUMN future_note TEXT');
  db.prepare('UPDATE am_record SET future_note = ? WHERE id = ?').run('未知字段也要保留', keep);

  return { q, keep, ev, other, anchor, forgotten, d1, d2 };
}

function tableRows(repo, table) {
  let rows = repo.getRawConnection().prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all();
  if (table === 'am_meta') {
    rows = rows.filter((row) => !(typeof row.key === 'string' && row.key.startsWith('transfer.')));
  }
  return JSON.parse(JSON.stringify(rows));
}

function canonicalState(repo) {
  const names = repo.getRawConnection()
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'am_%' ORDER BY name")
    .all()
    .map((row) => row.name)
    .filter((name) => name !== 'am_meta');
  const out = {};
  for (const name of names) out[name] = tableRows(repo, name);
  return out;
}

function fullState(repo) {
  return { ...canonicalState(repo), am_meta: tableRows(repo, 'am_meta') };
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

async function runChain(w, tx = TX, ctx = scope()) {
  const frozen = await w.handle.transfer.freeze({ ...ctx, transactionId: tx });
  assert.equal(frozen.ok, true, JSON.stringify(frozen));
  const snapshot = await w.handle.transfer.exportSnapshot(ctx);
  assert.equal(snapshot.schema, 'dsh.memory-snapshot');
  const backup = await w.handle.transfer.backup(snapshot, tx, ctx);
  assert.equal(backup.ok, true, JSON.stringify(backup));
  const staged = await w.handle.transfer.stage(snapshot, tx, ctx);
  assert.equal(staged.ok, true, JSON.stringify(staged));
  const removed = await w.handle.transfer.removeSource(snapshot, tx, ctx);
  assert.equal(removed.ok, true, JSON.stringify(removed));
  const activated = await w.handle.transfer.activate(tx, ctx);
  assert.equal(activated.ok, true, JSON.stringify(activated));
  return { frozen, snapshot, backup, staged, removed, activated };
}

// ---------------------------------------------------------------------------
// full chain
// ---------------------------------------------------------------------------

test('M2-02 transfer: full six-step chain preserves all canonical state incl. tombstone/anchor/touch/provenance and never self-switches', async (t) => {
  const w = makeWorld(t);
  const ids = seedUniverse(w.repo);
  const before = canonicalState(w.repo);
  const beforeMeta = tableRows(w.repo, 'am_meta');

  const chain = await runChain(w);
  assert.equal(chain.frozen.phase, 'prepared');
  assert.equal(chain.backup.hash, sha256(JSON.stringify(chain.snapshot)));
  assert.equal(chain.backup.hash, transferSnapshotHash(chain.snapshot));
  assert.equal(existsSync(chain.backup.file), true);
  assert.equal(chain.staged.hash, chain.backup.hash);
  assert.equal(chain.staged.count, chain.snapshot.entries.length);
  assert.equal(chain.activated.phase, 'complete');

  const snapshot = chain.snapshot;
  assert.equal(snapshot.schema, 'dsh.memory-snapshot');
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.ownerId, OWNER_ID);
  assert.equal(snapshot.entries.length, snapshot.extensions.associativeMemory.tables.am_record.length);
  assert.equal(snapshot.extensions.associativeMemory.tables.am_tombstone.length, 1);
  assert.equal(snapshot.extensions.associativeMemory.tables.am_record.find((r) => r.id === ids.forgotten).state, 'forgotten');

  const keepEntry = snapshot.entries.find((entry) => entry.id === ids.keep);
  assert.equal(keepEntry.entry.herWords, `原话 ${ids.keep}`);
  assert.equal(keepEntry.entry.scope, OWNER_DESK);
  assert.equal(keepEntry.entry.curiosityState, 'cooling');
  assert.equal(keepEntry.entry.touchCount, 2);
  assert.equal(keepEntry.entry.touchKinds[0], 'explore');
  assert.equal(keepEntry.entry.provenance.fromQuestionId, ids.q.questionId);
  assert.deepEqual(keepEntry.entry.provenance.evidenceIds, [ids.ev]);
  assert.equal(keepEntry.entry.future_note, undefined, 'hydrated entry does not pretend an unknown column is a known field');
  assert.equal(snapshot.extensions.associativeMemory.tables.am_record.find((r) => r.id === ids.keep).future_note, '未知字段也要保留');
  const anchorEntry = snapshot.entries.find((entry) => entry.id === ids.anchor);
  assert.equal(anchorEntry.entry.anchorKind, 'commitment');
  assert.equal(anchorEntry.entry.anchorSourceRef, `anchor-source:${ids.anchor}`);
  assert.equal(anchorEntry.entry.ownerConfirmed, true);
  assert.equal(anchorEntry.entry.reviewAt, T_FUTURE);

  // Completeness: every canonical table except am_meta equals pre-transfer.
  assert.deepEqual(canonicalState(w.repo), before);
  assert.equal(w.repo.getMeta('custom.marker'), 'keep-me');
  const metaAfter = tableRows(w.repo, 'am_meta');
  for (const row of beforeMeta) {
    assert.ok(
      metaAfter.some((after) => after.key === row.key && after.value === row.value),
      `am_meta row ${row.key} must be preserved`,
    );
  }
  assert.equal(w.repo.getRecord(ids.forgotten).state, 'forgotten');
  assert.equal(w.repo.getTombstone(ids.forgotten).action, 'forget');
  assert.equal(w.repo.getTombstone(ids.forgotten).at, T0);

  // Index catch-up after removeSource/activate: recall sees live records but
  // never the forgotten one.
  const recalled = await w.handle.recall({ ...scope(), query: '渡鸦', topK: 20 });
  assert.equal(recalled.ok, true, JSON.stringify(recalled));
  assert.equal(recalled.hits.some((hit) => hit.recordId === ids.forgotten), false);
  assert.equal(w.handle.read({ ...scope(), id: ids.forgotten }), null);
  assert.ok(w.handle.read({ ...scope(), id: ids.keep }));
  assert.equal(w.handle.read({ ...scope(), id: ids.anchor }).ref.id, ids.anchor);

  const status = w.handle.internal.transfer.status(scope());
  assert.equal(status.ok, true);
  assert.equal(status.phase, 'complete');
  assert.equal(status.frozen, false);
  assert.deepEqual(status.journal.phases, [...TRANSFER_PHASES]);

  // No self-switch: the transfer never called owner-confirmation APIs.
  assert.equal(w.spies.setEnabled, 0);
  assert.equal(w.spies.requestConnection, 0);
  assert.equal(w.flags.enabled, true);
});

test('M2-02 transfer: unknown snapshot/ext/entry fields survive activate and the next export', async (t) => {
  const w = makeWorld(t);
  const ids = seedUniverse(w.repo);
  const ctx = scope();

  await w.handle.transfer.freeze({ ...ctx, transactionId: 'tx-unknown' });
  const snapshot = await w.handle.transfer.exportSnapshot(ctx);
  snapshot.unknownTop = { keep: 'yes' };
  snapshot.extensions.unknownVendor = { version: 7 };
  snapshot.extensions.associativeMemory.futureSection = { note: 'future' };
  snapshot.entries.find((entry) => entry.id === ids.keep).entry.futureEntryField = 'keep-entry';

  // The journal hash is over the exact snapshot fish would hash; adjust it
  // after adding fields, as an older/newer source snapshot would have had.
  const journal = JSON.parse(w.repo.getMeta('transfer.current'));
  journal.snapshotHash = transferSnapshotHash(snapshot);
  w.repo.setMeta('transfer.current', JSON.stringify(journal));
  // the owner-scoped journal is authoritative (transfer.current is only the
  // last-written compatibility mirror).
  w.repo.setMeta(`transfer.current.${encodeURIComponent(OWNER_ID)}`, JSON.stringify(journal));

  assert.equal((await w.handle.transfer.backup(snapshot, 'tx-unknown', ctx)).ok, true);
  assert.equal((await w.handle.transfer.stage(snapshot, 'tx-unknown', ctx)).ok, true);
  assert.equal((await w.handle.transfer.removeSource(snapshot, 'tx-unknown', ctx)).ok, true);
  assert.equal((await w.handle.transfer.activate('tx-unknown', ctx)).ok, true);

  // A second transfer exports the still-preserved unknowns.
  await w.handle.transfer.freeze({ ...ctx, transactionId: 'tx-unknown-2' });
  const next = await w.handle.transfer.exportSnapshot(ctx);
  assert.deepEqual(next.unknownTop, { keep: 'yes' });
  assert.deepEqual(next.extensions.unknownVendor, { version: 7 });
  assert.deepEqual(next.extensions.associativeMemory.futureSection, { note: 'future' });
  assert.equal(next.entries.find((entry) => entry.id === ids.keep).entry.futureEntryField, 'keep-entry');
  assert.equal(
    next.extensions.associativeMemory.tables.am_record.find((row) => row.id === ids.keep).future_note,
    '未知字段也要保留',
  );
});

// ---------------------------------------------------------------------------
// failures / retries / state chain
// ---------------------------------------------------------------------------

test('M2-02 transfer: wrong state/hash/version at each step leaves the journal phase unchanged, then retry succeeds', async (t) => {
  const w = makeWorld(t);
  const rec = addRecord(w.repo, { gist: 'gist one' });
  const ctx = scope();

  const beforeFreeze = transferFailure(() => w.handle.transfer.exportSnapshot(ctx));
  assert.equal(beforeFreeze.code, 'STALE');

  assert.equal((await w.handle.transfer.freeze({ ...ctx, transactionId: TX })).ok, true);
  const snapshot = await w.handle.transfer.exportSnapshot(ctx);
  // freeze blocks normal gated memory access until the chain completes/rolls back
  const frozenRecall = await w.handle.recall({ ...ctx, query: '渡鸦', topK: 5 });
  assert.equal(frozenRecall.ok, false);
  assert.equal(frozenRecall.reason, 'transfer-frozen');
  assert.equal(w.handle.read({ ...ctx, id: rec }), null);

  // exportSnapshot cannot run twice after the phase advanced past prepared
  const earlyRemove = transferFailure(() => w.handle.transfer.removeSource(snapshot, TX, ctx));
  assert.equal(earlyRemove.code, 'STALE');
  const stageBeforeBackup = transferFailure(() => w.handle.transfer.stage(snapshot, TX, ctx));
  assert.equal(stageBeforeBackup.code, 'STALE');
  assert.equal(w.handle.internal.transfer.status(ctx).phase, 'prepared');

  // tampered snapshot → backup STALE, no phase move
  const tampered = JSON.parse(JSON.stringify(snapshot));
  tampered.entries[0].entry.gist = 'tampered';
  const badBackup = transferFailure(() => w.handle.transfer.backup(tampered, TX, ctx));
  assert.equal(badBackup.code, 'STALE');
  assert.equal(w.handle.internal.transfer.status(ctx).phase, 'prepared');

  const backup = await w.handle.transfer.backup(snapshot, TX, ctx);
  assert.equal(backup.ok, true, JSON.stringify(backup));
  assert.equal(w.handle.internal.transfer.status(ctx).phase, 'backed-up');

  // version / owner / missing-extension validation → INVALID, phase stays
  const wrongVersion = JSON.parse(JSON.stringify(snapshot));
  wrongVersion.version = 2;
  assert.equal(transferFailure(() => w.handle.transfer.stage(wrongVersion, TX, ctx)).code, 'INVALID');
  const wrongOwner = JSON.parse(JSON.stringify(snapshot));
  wrongOwner.ownerId = 'someone-else';
  assert.equal(transferFailure(() => w.handle.transfer.stage(wrongOwner, TX, ctx)).code, 'INVALID');
  const noExt = JSON.parse(JSON.stringify(snapshot));
  delete noExt.extensions.associativeMemory;
  assert.equal(transferFailure(() => w.handle.transfer.stage(noExt, TX, ctx)).code, 'INVALID');
  const noSchema = JSON.parse(JSON.stringify(snapshot));
  noSchema.schema = 'other';
  assert.equal(transferFailure(() => w.handle.transfer.stage(noSchema, TX, ctx)).code, 'INVALID');
  assert.equal(w.handle.internal.transfer.status(ctx).phase, 'backed-up');

  const staged = await w.handle.transfer.stage(snapshot, TX, ctx);
  assert.equal(staged.ok, true, JSON.stringify(staged));
  // same tx + same snapshot after staged is an idempotent replay
  const stagedAgain = await w.handle.transfer.stage(snapshot, TX, ctx);
  assert.equal(stagedAgain.ok, true);
  assert.equal(stagedAgain.replayed, true);
  assert.equal(w.handle.internal.transfer.status(ctx).phase, 'staged');

  // the source changing during transfer blocks removeSource (source retained)
  const original = w.repo.getRecord(rec).gist;
  w.repo.updateRecord(rec, { gist: 'changed during transfer', updatedAt: T0 });
  const changed = transferFailure(() => w.handle.transfer.removeSource(snapshot, TX, ctx));
  assert.equal(changed.code, 'STALE');
  assert.equal(w.repo.getRecord(rec).gist, 'changed during transfer');
  assert.equal(w.handle.internal.transfer.status(ctx).phase, 'staged');
  w.repo.updateRecord(rec, { gist: original, updatedAt: T0 });

  const removed = await w.handle.transfer.removeSource(snapshot, TX, ctx);
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(w.repo.findRecords({}).length, 0);
  assert.equal(w.handle.internal.transfer.status(ctx).phase, 'source-removed');

  const activated = await w.handle.transfer.activate(TX, ctx);
  assert.equal(activated.ok, true, JSON.stringify(activated));
  assert.equal(w.repo.getRecord(rec).gist, original);
  assert.equal(w.handle.internal.transfer.status(ctx).phase, 'complete');

  // repeat with the same transaction id: no duplicate work
  const activatedAgain = await w.handle.transfer.activate(TX, ctx);
  assert.equal(activatedAgain.ok, true);
  assert.equal(activatedAgain.replayed, true);
  assert.equal(w.handle.internal.transfer.status(ctx).phase, 'complete');
  assert.equal(w.repo.findRecords({}).length, 1);
});

// ---------------------------------------------------------------------------
// resume after "restart" / rollback
// ---------------------------------------------------------------------------

test('M2-02 transfer: journal in am_meta resumes after a restart (fresh service) and rollback after removeSource restores from the backup', async (t) => {
  const w = makeWorld(t);
  seedUniverse(w.repo);
  const before = canonicalState(w.repo);
  const ctx = scope();

  assert.equal((await w.handle.transfer.freeze({ ...ctx, transactionId: TX })).ok, true);
  const snapshot = await w.handle.transfer.exportSnapshot(ctx);
  assert.equal((await w.handle.transfer.backup(snapshot, TX, ctx)).ok, true);
  assert.equal((await w.handle.transfer.stage(snapshot, TX, ctx)).ok, true);

  // "restart": a new service instance over the same Repository resumes from
  // the persisted am_meta journal (no in-memory state was carried over).
  const svc2 = createTransferService({
    repository: w.repo,
    ownerId: OWNER_ID,
    providerId: PROVIDER_ID,
    backupDirectory: w.backupDir,
    now: () => T0,
  });
  assert.equal(svc2.getJournal().phase, 'staged');
  const removed = svc2.removeSource(snapshot, TX, ctx);
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(w.repo.findRecords({}).length, 0);
  assert.equal(svc2.getJournal().phase, 'source-removed');

  // Rollback before activate: restore the verified backup snapshot.
  const rolled = svc2.rollback(TX, ctx);
  assert.equal(rolled.ok, true, JSON.stringify(rolled));
  assert.equal(rolled.phase, 'rolled-back');
  assert.equal(svc2.getJournal().phase, 'rolled-back');
  assert.equal(svc2.isFrozen(), false);
  assert.deepEqual(canonicalState(w.repo), before);

  // A fresh transfer after rollback can complete through the handle again.
  await runChain(w, 'tx-after-rollback', ctx);
  assert.deepEqual(canonicalState(w.repo), before);
  assert.equal(w.handle.internal.transfer.status(ctx).phase, 'complete');

  // After complete, a later write is undone by rollback to the backup snapshot.
  w.repo.updateRecord(before.am_record[0].id, { gist: 'post-transfer change', updatedAt: T0 });
  const rolled2 = w.handle.internal.transfer.rollback({ ...ctx, transactionId: 'tx-after-rollback' });
  assert.equal(rolled2.ok, true, JSON.stringify(rolled2));
  assert.deepEqual(canonicalState(w.repo), before);
  assert.equal(w.handle.internal.transfer.status(ctx).phase, 'rolled-back');
});

// ---------------------------------------------------------------------------
// permissions / owner-confirmation boundary
// ---------------------------------------------------------------------------

test('M2-02 transfer: owner boundary — Session Gate context works, missing owner confirmation is NOT_OWNER; paused owner-confirmed receipt drives the chain', async (t) => {
  const w = makeWorld(t);
  addRecord(w.repo);
  const ctx = scope();

  const anon = transferFailure(() => w.handle.transfer.freeze());
  assert.equal(anon.code, 'NOT_OWNER');
  const badSession = transferFailure(() => w.handle.transfer.freeze({ ...ctx, sessionId: 'nobody' }));
  assert.equal(badSession.code, 'NOT_OWNER');
  const badChannel = transferFailure(() => w.handle.transfer.freeze({ ...ctx, context: { channelId: 'group:g1' } }));
  assert.equal(badChannel.code, 'NOT_OWNER');
  const statusAnonymous = w.handle.internal.transfer.status({});
  assert.equal(statusAnonymous.ok, false, 'an unauthenticated empty status must still fail closed');
  assert.equal(statusAnonymous.code, 'NOT_OWNER');

  // Fish pauses sessions during a transfer; the owner-confirmed transfer
  // receipt is then the authority (the Session Gate alone would deny).
  // This is the SOURCE side of fish's transaction (from=provider): the
  // target-side stage/activate must be refused by a source-only receipt.
  w.flags.paused = true;
  w.receiptRef.current = { id: 'tx-receipt', from: PROVIDER_ID, to: 'native', phase: 'prepared' };
  const frozen = await w.handle.transfer.freeze();
  assert.equal(frozen.ok, true, JSON.stringify(frozen));
  assert.equal(frozen.transactionId, 'tx-receipt');
  const snapshot = await w.handle.transfer.exportSnapshot();
  assert.equal(snapshot.ownerId, OWNER_ID);
  assert.equal((await w.handle.transfer.backup(snapshot, 'tx-receipt')).ok, true);
  const sourceCannotStage = transferFailure(() => w.handle.transfer.stage(snapshot, 'tx-receipt'));
  assert.equal(sourceCannotStage.code, 'NOT_OWNER');
  const sourceCannotActivate = transferFailure(() => w.handle.transfer.activate('tx-receipt'));
  assert.equal(sourceCannotActivate.code, 'NOT_OWNER');
  assert.equal((await w.handle.transfer.removeSource(snapshot, 'tx-receipt')).ok, true);
  // fish then commits the target and writes phase complete on the receipt.
  w.receiptRef.current = { ...w.receiptRef.current, phase: 'complete' };
  w.flags.paused = false;
  assert.equal(w.handle.internal.transfer.status(scope()).phase, 'complete');
  assert.equal(w.handle.internal.transfer.status(scope()).frozen, false);

  // A receipt for another provider cannot authorise a new transfer.
  w.receiptRef.current = { id: 'tx-other', from: 'other-provider', to: 'another', phase: 'prepared' };
  const otherReceipt = transferFailure(() => w.handle.transfer.freeze());
  assert.equal(otherReceipt.code, 'NOT_OWNER');
  // A transaction id that does not match the receipt is STALE.
  w.receiptRef.current = { id: 'tx-receipt-2', from: PROVIDER_ID, to: 'native', phase: 'prepared' };
  const mismatch = transferFailure(() => w.handle.transfer.freeze({ transactionId: 'tx-something-else' }));
  assert.equal(mismatch.code, 'STALE');
  // A completed receipt is not a pending confirmation.
  w.receiptRef.current = { id: 'tx-done', from: PROVIDER_ID, to: 'native', phase: 'complete' };
  const completeReceipt = transferFailure(() => w.handle.transfer.freeze());
  assert.equal(completeReceipt.code, 'NOT_OWNER');

  w.handle.dispose();
  const afterDispose = transferFailure(() => w.handle.transfer.freeze({ ...ctx, transactionId: 'tx-after-dispose' }));
  assert.equal(afterDispose.code, 'NOT_OWNER');
});

test('M2-02 transfer: backup needs a configured directory and a snapshot owner match (clean failures, retryable)', async (t) => {
  const w = makeWorld(t);
  addRecord(w.repo);
  const ctx = scope();
  assert.equal((await w.handle.transfer.freeze({ ...ctx, transactionId: TX })).ok, true);
  const snapshot = await w.handle.transfer.exportSnapshot(ctx);

  const wrongOwner = JSON.parse(JSON.stringify(snapshot));
  wrongOwner.ownerId = 'other-owner';
  assert.equal(transferFailure(() => w.handle.transfer.backup(wrongOwner, TX, ctx)).code, 'INVALID');
  assert.equal(w.handle.internal.transfer.status(ctx).phase, 'prepared');

  // Same-repository transfer service without backupDirectory: backup fails
  // closed (INVALID path is the snapshot check; here UNAVAILABLE for the dir),
  // and the journal stays retryable with a configured directory.
  const noDir = createTransferService({
    repository: w.repo,
    ownerId: OWNER_ID,
    providerId: PROVIDER_ID,
    now: () => T0,
  });
  const noDirectory = noDir.backup(snapshot, TX, ctx);
  assert.equal(noDirectory.ok, false);
  assert.equal(noDirectory.code, 'UNAVAILABLE');
  assert.equal(noDir.getJournal().phase, 'prepared');

  const withDir = createTransferService({
    repository: w.repo,
    ownerId: OWNER_ID,
    providerId: PROVIDER_ID,
    backupDirectory: w.backupDir,
    now: () => T0,
  });
  const backup = withDir.backup(snapshot, TX, ctx);
  assert.equal(backup.ok, true, JSON.stringify(backup));
});

// ---------------------------------------------------------------------------
// fish 1.3.5 memory-transaction: two endpoints, source handle != target handle
// (fish only calls source.freeze(); the target is admitted by its receipt)
// ---------------------------------------------------------------------------

test('M2-02 fish dual: fish→fish across two handles (no target.freeze) runs the real transaction sequence', async (t) => {
  const receiptRef = { current: null };
  const src = makeWorld(t, { receiptRef });
  const dst = makeWorld(t, { receiptRef });
  const ids = seedUniverse(src.repo);
  const before = canonicalState(src.repo);
  const tx = 'tx-dual-fish-0001';
  receiptRef.current = { id: tx, from: PROVIDER_ID, to: PROVIDER_ID, phase: 'prepared' };

  const frozen = await src.handle.transfer.freeze();
  assert.equal(frozen.ok, true, JSON.stringify(frozen));
  const snapshot = await src.handle.transfer.exportSnapshot();
  const hash = transferSnapshotHash(snapshot);
  assert.equal(hash, sha256(JSON.stringify(snapshot)));
  const sourceBackup = await src.handle.transfer.backup(snapshot, tx);
  assert.equal(sourceBackup.ok, true, JSON.stringify(sourceBackup));
  assert.equal(existsSync(sourceBackup.file), true);
  receiptRef.current = {
    ...receiptRef.current,
    phase: 'backed-up',
    backup: sourceBackup.file,
    hash,
    count: snapshot.entries.length,
  };

  // fish has never called target.freeze(): the target adopts the receipt.
  const targetBackup = await dst.handle.transfer.backup(snapshot, tx);
  assert.equal(targetBackup.ok, true, JSON.stringify(targetBackup));
  const staged = await dst.handle.transfer.stage(snapshot, tx);
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.hash, hash);
  assert.equal(staged.count, snapshot.entries.length);
  receiptRef.current = { ...receiptRef.current, phase: 'staged' };

  const removed = await src.handle.transfer.removeSource(snapshot, tx);
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(src.repo.findRecords({}).length, 0);
  receiptRef.current = { ...receiptRef.current, phase: 'source-removed' };

  const activated = await dst.handle.transfer.activate(tx);
  assert.equal(activated.ok, true, JSON.stringify(activated));
  assert.equal(activated.phase, 'complete');
  receiptRef.current = { ...receiptRef.current, phase: 'complete' };

  assert.deepEqual(canonicalState(dst.repo), before);
  // The source endpoint never receives a final call after target.activate();
  // observing the completed fish receipt settles its local journal.
  assert.equal(src.handle.internal.transfer.status(scope()).phase, 'complete');
  assert.equal(src.handle.internal.transfer.status(scope()).frozen, false);
  assert.equal(dst.handle.internal.transfer.status(scope()).phase, 'complete');
  assert.equal(dst.repo.getRecord(ids.forgotten).state, 'forgotten');
  assert.equal(dst.repo.getTombstone(ids.forgotten).action, 'forget');

  const recalled = await dst.handle.recall({ ...scope(), query: '渡鸦', topK: 20 });
  assert.equal(recalled.ok, true, JSON.stringify(recalled));
  assert.equal(recalled.hits.some((hit) => hit.recordId === ids.forgotten), false);
  assert.equal(dst.handle.read({ ...scope(), id: ids.forgotten }), null);
  assert.ok(dst.handle.read({ ...scope(), id: ids.keep }));
  assert.equal(src.spies.setEnabled, 0);
  assert.equal(src.spies.requestConnection, 0);
  assert.equal(dst.spies.setEnabled, 0);
  assert.equal(dst.spies.requestConnection, 0);
});

test('M2-02 fish dual: native→fish target admission works with a generic entries-only snapshot (native mapping)', async (t) => {
  const receiptRef = { current: null };
  const dst = makeWorld(t, { receiptRef });
  const tx = 'tx-dual-native-0001';
  const nativeSnapshot = {
    schema: 'dsh.memory-snapshot',
    version: 1,
    ownerId: OWNER_ID,
    entries: [
      { id: 'mem-1', entry: { content: 'hello from native', title: 'hello', status: 'active' } },
      { id: 'mem-2', entry: { content: 'second native entry', title: 'second' } },
    ],
    assets: [],
    extensions: {},
    throughEventId: 'ev_1',
  };
  receiptRef.current = { id: tx, from: 'native', to: PROVIDER_ID, phase: 'prepared' };

  // No backupDirectory here (exactly the bug repro shape): a target's backup
  // keeps a verified copy in am_meta because fish uses source.backup's path
  // for a native source.
  const targetSvc = createTransferService({
    repository: dst.repo,
    ownerId: OWNER_ID,
    providerId: PROVIDER_ID,
    now: () => T0,
    transferStatus: () => receiptRef.current,
  });
  const backup = targetSvc.backup(nativeSnapshot, tx);
  assert.equal(backup.ok, true, JSON.stringify(backup));
  assert.equal(backup.hash, transferSnapshotHash(nativeSnapshot));
  assert.equal(backup.file, null);
  receiptRef.current = {
    ...receiptRef.current, phase: 'backed-up', hash: backup.hash, count: nativeSnapshot.entries.length,
  };

  const staged = targetSvc.stage(nativeSnapshot, tx);
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.hash, transferSnapshotHash(nativeSnapshot));
  assert.equal(staged.count, nativeSnapshot.entries.length);
  receiptRef.current = { ...receiptRef.current, phase: 'staged' };

  // native's source.removeSource happened on its own endpoint.
  receiptRef.current = { ...receiptRef.current, phase: 'source-removed' };
  const activated = await dst.handle.transfer.activate(tx);
  assert.equal(activated.ok, true, JSON.stringify(activated));
  receiptRef.current = { ...receiptRef.current, phase: 'complete' };

  assert.equal(dst.repo.findRecords({}).length, 2);
  const first = dst.repo.getRecord('mem-1');
  assert.equal(first.gist, 'hello from native');
  assert.equal(first.herWords, 'hello from native');
  assert.equal(first.state, 'provisional');
  assert.equal(first.curiosityState, 'fresh');
  assert.ok(dst.handle.read({ ...scope(), id: 'mem-1' }));

  // The snapshot's unknown top-level field (native throughEventId) survives.
  await dst.handle.transfer.freeze({ ...scope(), transactionId: 'tx-dual-native-next' });
  const next = await dst.handle.transfer.exportSnapshot(scope());
  assert.equal(next.throughEventId, 'ev_1');
  assert.equal(next.extensions.associativeMemory.tables.am_record.length, 2);
});

test('M2-02 fish dual: fish→native source-only flow finishes; source journal settles complete and source gate unfreezes', async (t) => {
  const receiptRef = { current: null };
  const w = makeWorld(t, { receiptRef });
  addRecord(w.repo);
  const tx = 'tx-dual-to-native-0001';
  receiptRef.current = { id: tx, from: PROVIDER_ID, to: 'native', phase: 'prepared' };

  assert.equal((await w.handle.transfer.freeze()).ok, true);
  const snapshot = await w.handle.transfer.exportSnapshot();
  const backup = await w.handle.transfer.backup(snapshot, tx);
  assert.equal(backup.ok, true, JSON.stringify(backup));
  receiptRef.current = { ...receiptRef.current, phase: 'staged' };

  // A source-only receipt does not authorise target-side steps.
  const stageDenied = transferFailure(() => w.handle.transfer.stage(snapshot, tx));
  assert.equal(stageDenied.code, 'NOT_OWNER');
  const activateDenied = transferFailure(() => w.handle.transfer.activate(tx));
  assert.equal(activateDenied.code, 'NOT_OWNER');

  const removed = await w.handle.transfer.removeSource(snapshot, tx);
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(w.repo.findRecords({}).length, 0);
  receiptRef.current = { ...receiptRef.current, phase: 'source-removed' };
  receiptRef.current = { ...receiptRef.current, phase: 'activated' };
  receiptRef.current = { ...receiptRef.current, phase: 'complete' };

  const status = w.handle.internal.transfer.status(scope());
  assert.equal(status.phase, 'complete');
  assert.equal(status.frozen, false);
  assert.equal((await w.handle.recall({ ...scope(), query: '渡鸦', topK: 5 })).ok, true);

  // fish writes the next transaction's journal before calling source.freeze()
  // again; the previous source journal (left source-removed) is then complete.
  receiptRef.current = { id: 'tx-dual-to-native-0002', from: PROVIDER_ID, to: 'native', phase: 'prepared' };
  const nextFreeze = await w.handle.transfer.freeze();
  assert.equal(nextFreeze.ok, true, JSON.stringify(nextFreeze));
  assert.equal(nextFreeze.transactionId, 'tx-dual-to-native-0002');
});

// ---------------------------------------------------------------------------
// bug-hunt round 2 regressions (BH-M2R2-02/03/04)
// ---------------------------------------------------------------------------

test('M2-02 regression (BH-M2R2-02): a rolled-back journal is terminal for freeze(); the next receipt id starts the next transaction', async (t) => {
  const receiptRef = { current: null };
  const w = makeWorld(t, { receiptRef });
  addRecord(w.repo);
  receiptRef.current = { id: 'tx-old-0001', from: PROVIDER_ID, to: 'native', phase: 'prepared' };
  assert.equal((await w.handle.transfer.freeze()).ok, true);
  assert.equal(w.handle.internal.transfer.status(scope()).journal.transactionId, 'tx-old-0001');
  const rolled = w.handle.internal.transfer.rollback({ ...scope(), transactionId: 'tx-old-0001' });
  assert.equal(rolled.ok, true, JSON.stringify(rolled));
  assert.equal(rolled.phase, 'rolled-back');
  assert.equal(w.handle.internal.transfer.status(scope()).frozen, false);

  receiptRef.current = { id: 'tx-new-0002', from: PROVIDER_ID, to: 'native', phase: 'prepared' };
  const again = await w.handle.transfer.freeze();
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.transactionId, 'tx-new-0002');
  assert.equal(w.handle.internal.transfer.status(scope()).journal.transactionId, 'tx-new-0002');
});

test('M2-02 regression (BH-M2R2-03): the freeze gate also denies settings-service writes (shared gate wrapper)', async (t) => {
  const w = makeWorld(t);
  const recordId = 'rec_frozen_settings_delete';
  addRecord(w.repo, { id: recordId });
  assert.equal((await w.handle.transfer.freeze({ ...scope(), transactionId: TX })).ok, true);
  const snapshot = w.handle.transfer.exportSnapshot(scope());
  assert.equal(snapshot.entries.length, 1);

  const del = w.handle.internal.settings.deleteRecord({
    ...scope(), opKey: 'op-frozen-settings-delete', recordId,
  });
  assert.equal(del.ok, false, 'settings must be frozen too');
  assert.notEqual(w.repo.getRecord(recordId).state, 'forgotten');
  assert.equal(w.repo.getRecord(recordId).gist, snapshot.entries[0].entry.gist);
  assert.equal(w.handle.internal.transfer.status(scope()).phase, 'prepared');

  const rolled = w.handle.internal.transfer.rollback({ ...scope(), transactionId: TX });
  assert.equal(rolled.ok, true, JSON.stringify(rolled));
  assert.equal(w.handle.internal.transfer.status(scope()).frozen, false);
});

test('M2-02 regression (BH-M2R2-04): transfer journals are owner-scoped; another owner cannot freeze/read/rollback them', (t) => {
  const w = makeWorld(t);
  const ctx = { sessionId: 'some-session', context: { channelId: OWNER_DESK } };
  const ownerA = createTransferService({
    repository: w.repo, ownerId: 'owner-a', providerId: PROVIDER_ID, now: () => T0,
  });
  const ownerB = createTransferService({
    repository: w.repo, ownerId: 'owner-b', providerId: PROVIDER_ID, now: () => T0,
  });
  assert.equal(ownerA.freeze({ ...ctx, transactionId: 'tx-owner-a-0001' }).ok, true);
  assert.equal(ownerA.isFrozen(), true);
  assert.equal(ownerB.isFrozen(), false, 'owner b must not be frozen by owner a');
  const statusB = ownerB.status(ctx);
  assert.equal(statusB.ok, true);
  assert.equal(statusB.journal, null);
  assert.equal(statusB.phase, null);
  const rollB = ownerB.rollback('tx-owner-a-0001', ctx);
  assert.equal(rollB.ok, false);
  assert.equal(ownerA.getJournal().phase, 'prepared');
});

test('M2-02 fish dual: the next transaction receipt supersedes a source-removed journal left by the previous transfer', async (t) => {
  const receiptRef = { current: null };
  const w = makeWorld(t, { receiptRef });
  addRecord(w.repo);
  receiptRef.current = { id: 'tx-src-old', from: PROVIDER_ID, to: 'native', phase: 'prepared' };
  assert.equal((await w.handle.transfer.freeze()).ok, true);
  const snapshot = await w.handle.transfer.exportSnapshot();
  assert.equal((await w.handle.transfer.backup(snapshot, 'tx-src-old')).ok, true);
  receiptRef.current = { ...receiptRef.current, phase: 'staged' };
  assert.equal((await w.handle.transfer.removeSource(snapshot, 'tx-src-old')).ok, true);

  // fish completed the previous transfer and wrote the next journal before
  // this source handle was touched again (the receipt is no longer tx-src-old).
  receiptRef.current = { id: 'tx-src-new', from: PROVIDER_ID, to: 'native', phase: 'prepared' };
  const next = await w.handle.transfer.freeze();
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.transactionId, 'tx-src-new');
  assert.equal(w.handle.internal.transfer.status(scope()).journal.transactionId, 'tx-src-new');
});

test('M2-02 fish dual: a target endpoint with a complete journal admits the next migration', async (t) => {
  const receiptRef = { current: null };
  const src = makeWorld(t, { receiptRef });
  const dst = makeWorld(t, { receiptRef });
  const runCycle = async (tx) => {
    receiptRef.current = { id: tx, from: PROVIDER_ID, to: PROVIDER_ID, phase: 'prepared' };
    assert.equal((await src.handle.transfer.freeze()).ok, true);
    const snapshot = await src.handle.transfer.exportSnapshot();
    const hash = transferSnapshotHash(snapshot);
    const sb = await src.handle.transfer.backup(snapshot, tx);
    assert.equal(sb.ok, true, JSON.stringify(sb));
    receiptRef.current = { ...receiptRef.current, phase: 'backed-up', hash, count: snapshot.entries.length };
    // FM-02: the second round targets a non-empty database, so explicit
    // confirmation is required (the first round's target is empty).
    const tb = await dst.handle.transfer.backup(snapshot, tx, { confirmOverwrite: true });
    assert.equal(tb.ok, true, JSON.stringify(tb));
    const st = await dst.handle.transfer.stage(snapshot, tx);
    assert.equal(st.ok, true, JSON.stringify(st));
    receiptRef.current = { ...receiptRef.current, phase: 'staged' };
    const rm = await src.handle.transfer.removeSource(snapshot, tx);
    assert.equal(rm.ok, true, JSON.stringify(rm));
    receiptRef.current = { ...receiptRef.current, phase: 'source-removed' };
    const ac = await dst.handle.transfer.activate(tx);
    assert.equal(ac.ok, true, JSON.stringify(ac));
    receiptRef.current = { ...receiptRef.current, phase: 'complete' };
  };

  addRecord(src.repo, { id: 'rec_second_round_1' });
  await runCycle('tx-second-round-0001');
  assert.equal(dst.handle.internal.transfer.status(scope()).phase, 'complete');

  addRecord(src.repo, { id: 'rec_second_round_2', gist: '第二轮的新记录' });
  const before2 = canonicalState(src.repo);
  await runCycle('tx-second-round-0002');
  assert.deepEqual(canonicalState(dst.repo), before2);
  const status = dst.handle.internal.transfer.status(scope());
  assert.equal(status.phase, 'complete');
  assert.equal(status.journal.transactionId, 'tx-second-round-0002');
});

test('M2-02 fish dual: exportSnapshot is retryable after source.backup when target.backup failed', async (t) => {
  const receiptRef = { current: null };
  const src = makeWorld(t, { receiptRef });
  const dst = makeWorld(t, { receiptRef });
  addRecord(src.repo);
  const tx = 'tx-retry-target-backup-0001';
  receiptRef.current = { id: tx, from: PROVIDER_ID, to: PROVIDER_ID, phase: 'prepared' };

  assert.equal((await src.handle.transfer.freeze()).ok, true);
  const snapshot = await src.handle.transfer.exportSnapshot();
  const hash = transferSnapshotHash(snapshot);
  const firstBackup = await src.handle.transfer.backup(snapshot, tx);
  assert.equal(firstBackup.ok, true, JSON.stringify(firstBackup));

  // fish's journal is still prepared (target.backup failed before its save),
  // so the retry calls freeze → exportSnapshot → backup again.
  const retryFreeze = await src.handle.transfer.freeze();
  assert.equal(retryFreeze.ok, true, JSON.stringify(retryFreeze));
  const retried = await src.handle.transfer.exportSnapshot();
  assert.equal(retried.schema, 'dsh.memory-snapshot');
  assert.deepEqual(retried, snapshot);
  assert.equal(transferSnapshotHash(retried), hash);
  const repeatBackup = await src.handle.transfer.backup(retried, tx);
  assert.equal(repeatBackup.ok, true, JSON.stringify(repeatBackup));
  assert.equal(repeatBackup.replayed, true);
  assert.equal(repeatBackup.hash, hash);

  const targetBackup = await dst.handle.transfer.backup(retried, tx);
  assert.equal(targetBackup.ok, true, JSON.stringify(targetBackup));
  receiptRef.current = { ...receiptRef.current, phase: 'backed-up', hash, count: snapshot.entries.length };
  assert.equal((await dst.handle.transfer.stage(retried, tx)).ok, true);
  receiptRef.current.phase = 'staged';
  assert.equal((await src.handle.transfer.removeSource(retried, tx)).ok, true);
  receiptRef.current.phase = 'source-removed';
  assert.equal((await dst.handle.transfer.activate(tx)).ok, true);
  receiptRef.current.phase = 'complete';
  assert.equal(dst.handle.internal.transfer.status(scope()).phase, 'complete');
});
