/**
 * M2-03 — delete cleanup / export / backup rotation tests.
 *
 * Every file database and backup directory lives in a fresh mkdtemp under
 * os.tmpdir() and is removed in t.after. Only synthetic placeholder memories
 * are used; no real fish data, profile or fish events file is touched.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb, applyMigrations, closeDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { createWriteService } from '../src/services/write-service.mjs';
import { createControlService, CONTROL_AUDIT } from '../src/services/control-service.mjs';
import { createRecallService } from '../src/services/recall-service.mjs';
import { createIndexer, indexGrams } from '../src/indexer/indexer.mjs';
import {
  createCleanupService,
  filterVectorCandidateIds,
  measureDeletionResidual,
  redactExportText,
  removeRecordFromFts,
  rotateBackupFiles,
  EXPORT_FORMAT,
  RECORD_INDEX_FTS_TABLE,
} from '../src/services/cleanup-service.mjs';

const NOW = '2026-12-27T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const GIST = '渡鸦能记住人脸，实验记录持续数年 【m2-03-正文甲】';
const WORDS = '原来能记好几年，不过实验只有 12 只鸟 【m2-03-原话乙】';
const BEE_GIST = '蜜蜂能认路，还会跳八字舞 【m2-03-蜜蜂丙】';
const BEE_WORDS = '蜜蜂跳八字舞的时候方向朝哪 【m2-03-蜜蜂原话丁】';

let seq = 0;
function nextId(prefix) {
  seq += 1;
  return `${prefix}_cleanup_t${seq}`;
}

function ownerReq(extra = {}) {
  return {
    sessionId: 'desk-1',
    context: { channelId: OWNER_DESK },
    ...extra,
  };
}

function makeServices(db, repo) {
  const write = createWriteService({ store: repo, now: () => NOW, newId: nextId });
  const indexer = createIndexer({ repository: repo, db, now: () => NOW });
  const recall = createRecallService({ store: repo, now: () => NOW, indexer });
  const control = createControlService({
    store: repo,
    now: () => NOW,
    newId: nextId,
    sensitiveCards: write.sensitiveCards,
  });
  const cleanup = createCleanupService({ store: repo, indexer, now: () => NOW, newId: nextId });
  return { write, indexer, recall, control, cleanup };
}

function createHarness(t, { file = false } = {}) {
  let dir = null;
  let dbPath = null;
  if (file) {
    dir = mkdtempSync(path.join(os.tmpdir(), 'associative-memory-m2-03-'));
    dbPath = path.join(dir, 'memory.sqlite');
  }
  let db = openDb(dbPath ?? ':memory:');
  let repo = new Repository(db, { now: () => NOW });
  let svc = makeServices(db, repo);
  const h = {
    get db() { return db; },
    get repo() { return repo; },
    get write() { return svc.write; },
    get indexer() { return svc.indexer; },
    get recall() { return svc.recall; },
    get control() { return svc.control; },
    get cleanup() { return svc.cleanup; },
    file: dbPath,
    dir,
    reopen() {
      repo.close();
      db = openDb(dbPath);
      repo = new Repository(db, { now: () => NOW });
      svc = makeServices(db, repo);
      return h;
    },
  };
  t.after(() => {
    try {
      repo.close();
    } catch {
      // already closed
    }
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
  });
  return h;
}

let seedNum = 0;
function seedRecord(h, options = {}) {
  seedNum += 1;
  const key = options.key ?? `seed${seedNum}`;
  const opened = h.write.openQuestion({
    opKey: `${key}-open`,
    herWords: options.questionWords ?? `渡鸦真的记得住人脸吗？${key}`,
    whyInteresting: '我想知道渡鸦能记多久',
    gap: { known: ['渡鸦会认人'], missing: `能记多久 ${key}` },
    whyNow: '这一轮她自己问起',
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const appraised = h.write.appraiseAndCommit({
    opKey: `${key}-appraise`,
    questionId: opened.questionId,
    herWords: options.herWords ?? WORDS,
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: options.gist ?? GIST },
  });
  assert.equal(appraised.ok, true, JSON.stringify(appraised));
  // M1-07: a sensitive classification holds a pending card instead of a
  // record. Accept it through the owner control plane so seedRecord always
  // returns the final record (the cleanup texts themselves are bland).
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
  return {
    recordId: final.recordId,
    questionId: opened.questionId,
    appraisalId: final.appraisalId,
  };
}

function insertRawRecord(repo, id, overrides = {}) {
  return repo.insertRecord({
    id,
    kind: 'episodic',
    entry: 'curiosity',
    domain: 'self',
    gist: `直接写入的记录 ${id}`,
    herWords: `直接写入的原话 ${id}`,
    confidence: 0.5,
    importance: 0.5,
    storageStrength: 0.5,
    retrievalStrength: 1.0,
    state: 'active',
    validFrom: NOW,
    lastTouchedAt: NOW,
    policyVersion: 'v1.1',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  });
}

function ftsRowCount(db, recordId) {
  try {
    return db
      .prepare(`SELECT COUNT(*) AS n FROM ${RECORD_INDEX_FTS_TABLE} WHERE record_id = ?`)
      .get(recordId).n;
  } catch {
    return 0;
  }
}

function textOfAll(db, sql) {
  return db.prepare(sql).all().map((row) => JSON.stringify(row)).join('\n');
}

function bodyAppearsInSearchableSurfaces(db, texts) {
  const tables = ['am_record', 'am_audit', 'am_idempotency', 'am_meta', 'am_tombstone'];
  for (const table of tables) {
    const text = textOfAll(db, `SELECT * FROM ${table}`);
    for (const body of texts) {
      if (text.includes(body)) return `${table}:${body}`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 1. forget erases the canonical body + the FTS row in the same transaction
// ---------------------------------------------------------------------------

test('M2-03: forget erases canonical gist/herWords and the FTS row in the same transaction; read/recall/search all hide it', (t) => {
  const h = createHarness(t, { file: true });
  const seeded = seedRecord(h, { key: 'basic', gist: GIST, herWords: WORDS });
  assert.deepEqual(h.indexer.catchUp().indexed, [seeded.recordId]);
  assert.ok(h.indexer.search('渡鸦').hits.some((hit) => hit.recordId === seeded.recordId));
  assert.ok(h.recall.read(ownerReq({ id: seeded.recordId })));
  assert.ok(h.recall.recall(ownerReq({ query: '渡鸦', topK: 10 })).hits
    .some((hit) => hit.record.id === seeded.recordId));
  assert.ok(h.control.search(ownerReq({ query: '渡鸦' })).records
    .some((record) => record.id === seeded.recordId));

  const deleted = h.control.deleteRecord(ownerReq({
    opKey: 'basic-forget',
    recordId: seeded.recordId,
    reason: '主人要求忘记 渡鸦 原话绝不入库',
  }));
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.equal(deleted.changed, true);
  assert.equal(deleted.state, 'forgotten');
  assert.equal(deleted.deletion_residual, 0);

  const record = h.repo.getRecord(seeded.recordId);
  assert.equal(record.state, 'forgotten');
  assert.equal(record.gist, '');
  assert.equal(record.herWords, null);
  assert.equal(record.id, seeded.recordId);

  const tombstone = h.repo.getTombstone(seeded.recordId);
  assert.ok(tombstone);
  assert.equal(tombstone.action, 'forget');
  assert.equal(tombstone.at, NOW);
  assert.match(tombstone.reasonHash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(tombstone).includes('主人'), false);
  assert.equal(JSON.stringify(tombstone).includes('渡鸦'), false);

  const forgottenAudits = h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_FORGOTTEN });
  assert.equal(forgottenAudits.length, 1);
  assert.equal(forgottenAudits[0].objectId, seeded.recordId);
  assert.match(forgottenAudits[0].beforeHash, /^[0-9a-f]{64}$/);
  assert.match(forgottenAudits[0].afterHash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(forgottenAudits[0]).includes(GIST), false);
  assert.equal(JSON.stringify(forgottenAudits[0]).includes(WORDS), false);
  assert.equal(JSON.stringify(forgottenAudits[0]).includes('主人要求忘记'), false);

  // Immediately after the canonical commit — no indexer.catchUp was run.
  assert.equal(ftsRowCount(h.db, seeded.recordId), 0);
  assert.equal(h.indexer.search('渡鸦').hits.some((hit) => hit.recordId === seeded.recordId), false);
  assert.equal(h.recall.read(ownerReq({ id: seeded.recordId })), null);
  assert.equal(h.recall.recall(ownerReq({ query: '渡鸦', topK: 10 })).hits.length, 0);
  assert.equal(h.control.search(ownerReq({ query: '渡鸦' })).records.length, 0);
  assert.equal(h.control.get(ownerReq({ id: seeded.recordId })).ok, false);
  assert.equal(h.control.whyRemembered(ownerReq({ recordId: seeded.recordId })).ok, false);

  // No searchable surface still contains the forgotten body.
  assert.equal(bodyAppearsInSearchableSurfaces(h.db, [GIST, WORDS]), null);

  const report = h.cleanup.deletionResidual(seeded.recordId, { bodyTexts: [GIST, WORDS] });
  assert.equal(report.ok, true);
  assert.equal(report.residual, 0);
  assert.equal(report.deletion_residual, 0);
  assert.deepEqual(report.checks, {
    canonical: 0,
    fts: 0,
    vector: 0,
    receipts: 0,
    audit: 0,
    meta: 0,
    indexSearch: 0,
  });
  assert.equal(report.bodyScanned, true);
  assert.equal(report.tombstoned, true);
  assert.equal(report.state, 'forgotten');
  assert.equal(report.vector.available, false);
  assert.equal(report.vector.fallback, 'fts5+keyword');
  assert.equal(report.scanned.receipts > 0, true);
  assert.equal(report.scanned.audits > 0, true);
});

// ---------------------------------------------------------------------------
// 2. repeat forget is idempotent; receipts / audit stay id/hash only
// ---------------------------------------------------------------------------

test('M2-03: repeat forget (same or new opKey) is idempotent; receipts and audits only carry ids/hashes', (t) => {
  const h = createHarness(t);
  const seeded = seedRecord(h, { key: 'idem', gist: GIST, herWords: WORDS });
  h.indexer.catchUp();

  const first = h.control.deleteRecord(ownerReq({ opKey: 'idem-forget', recordId: seeded.recordId }));
  assert.equal(first.ok, true);
  assert.equal(first.changed, true);
  assert.equal(first.deletion_residual, 0);

  const replay = h.control.deleteRecord(ownerReq({ opKey: 'idem-forget', recordId: seeded.recordId }));
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.recordId, seeded.recordId);
  assert.equal(replay.changed, true, 'the stored receipt still describes the first forget');

  const again = h.control.delete(ownerReq({ opKey: 'idem-forget-2', recordId: seeded.recordId }));
  assert.equal(again.ok, true);
  assert.equal(again.changed, false);
  assert.equal(again.state, 'forgotten');
  // FM-08: after the first forget scrubbed the body, this new-opKey retry has
  // no body text to rescan. A structural-only check must not be reported as a
  // verified zero: it is explicitly unverified (null), not 0.
  assert.equal(again.deletion_residual, null);
  assert.equal(again.deletion_residual_status, 'unverified_no_body_basis');
  assert.equal(again.completeScan, false);
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_FORGOTTEN }).length, 1);
  assert.equal(h.repo.findTouches({}).length, 0);

  // Replay does not write a second audit or a second tombstone.
  const tombstone = h.repo.getTombstone(seeded.recordId);
  assert.equal(tombstone.action, 'forget');
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM am_tombstone').get().n, 1);

  const receipt = h.repo.getIdempotency('idem-forget');
  assert.equal(receipt.pending, false);
  const receiptText = JSON.stringify(receipt.result);
  assert.equal(receiptText.includes(GIST), false);
  assert.equal(receiptText.includes(WORDS), false);
  assert.equal(receiptText.includes('gist'), false);
  assert.equal(receiptText.includes('herWords'), false);
  assert.equal(receipt.result.recordId, seeded.recordId);
  assert.equal(receipt.result.deletion_residual, 0);
  assert.equal(receipt.result.state, 'forgotten');
  assert.equal(typeof receipt.result.changed, 'boolean');
  assert.match(receipt.payloadHash, /^[0-9a-f]{64}$/);

  // The whole receipt/audit/meta text has no forgotten body.
  assert.equal(bodyAppearsInSearchableSurfaces(h.db, [GIST, WORDS]), null);
  const allAudits = textOfAll(h.db, 'SELECT * FROM am_audit');
  assert.equal(allAudits.includes(GIST), false);
  assert.equal(allAudits.includes(WORDS), false);
  const allReceipts = textOfAll(h.db, 'SELECT * FROM am_idempotency');
  assert.equal(allReceipts.includes(GIST), false);
  assert.equal(allReceipts.includes(WORDS), false);
});

// ---------------------------------------------------------------------------
// 3. crash/reopen: forgotten is still invisible before any index maintenance;
//    a stale ghost FTS row cannot surface; rebuild/catchUp do not resurrect.
// ---------------------------------------------------------------------------

test('M2-03: after forget + process death before indexing, reopen stays invisible; ghost FTS filtered; rebuild does not resurrect', (t) => {
  const h = createHarness(t, { file: true });
  const seeded = seedRecord(h, { key: 'reopen', gist: GIST, herWords: WORDS });
  h.indexer.catchUp();
  assert.ok(h.indexer.search('渡鸦').hits.some((hit) => hit.recordId === seeded.recordId));

  const deleted = h.control.deleteRecord(ownerReq({ opKey: 'reopen-forget', recordId: seeded.recordId }));
  assert.equal(deleted.ok, true);
  assert.equal(deleted.deletion_residual, 0);
  // No indexer call here: simulate the process dying right after COMMIT.
  h.reopen();

  assert.equal(h.repo.getRecord(seeded.recordId).state, 'forgotten');
  assert.equal(h.repo.getRecord(seeded.recordId).gist, '');
  assert.equal(h.recall.read(ownerReq({ id: seeded.recordId })), null);
  assert.equal(h.recall.recall(ownerReq({ query: '渡鸦', topK: 10 })).hits.length, 0);
  assert.equal(h.indexer.search('渡鸦').hits.length, 0);
  assert.equal(ftsRowCount(h.db, seeded.recordId), 0);

  // Even a stale derived ghost row (as a post-commit index failure could have
  // left in an older implementation) must never be surfaced again.
  h.db.prepare(
    `INSERT INTO ${RECORD_INDEX_FTS_TABLE} (record_id, gist, her_words, grams) VALUES (?, ?, ?, ?)`,
  ).run(seeded.recordId, GIST, WORDS, indexGrams(`${GIST} ${WORDS}`));
  assert.equal(ftsRowCount(h.db, seeded.recordId), 1);
  assert.equal(h.indexer.search('渡鸦').hits.some((hit) => hit.recordId === seeded.recordId), false);
  assert.equal(h.recall.recall(ownerReq({ query: '渡鸦', topK: 10 })).hits.some(
    (hit) => hit.record.id === seeded.recordId,
  ), false);

  // The next catchUp removes the ghost; a full rebuild never brings it back.
  const caught = h.indexer.catchUp();
  assert.equal(caught.ok, true);
  assert.equal(caught.removed.includes(seeded.recordId), true);
  assert.equal(ftsRowCount(h.db, seeded.recordId), 0);

  const rebuilt = h.indexer.rebuild();
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.indexed.includes(seeded.recordId), false);
  assert.equal(ftsRowCount(h.db, seeded.recordId), 0);
  assert.equal(h.indexer.search('渡鸦').hits.length, 0);
  assert.equal(h.indexer.getStatus().eligible, 0);

  h.reopen();
  assert.equal(h.recall.read(ownerReq({ id: seeded.recordId })), null);
  assert.equal(h.indexer.search('渡鸦').hits.length, 0);
  assert.equal(h.repo.getRecord(seeded.recordId).gist, '');
});

// ---------------------------------------------------------------------------
// 4. true same-transaction atomicity: fail the tombstone insert and nothing
//    (record body / FTS / opKey) may have changed.
// ---------------------------------------------------------------------------

test('M2-03: if the tombstone write fails, the canonical scrub and the FTS delete roll back together', (t) => {
  const h = createHarness(t);
  const seeded = seedRecord(h, { key: 'atomic', gist: GIST, herWords: WORDS });
  h.indexer.catchUp();
  const before = h.repo.getRecord(seeded.recordId);
  assert.ok(h.indexer.search('渡鸦').hits.some((hit) => hit.recordId === seeded.recordId));

  h.db.exec(`
    CREATE TRIGGER block_tombstone_insert
    BEFORE INSERT ON am_tombstone
    BEGIN
      SELECT RAISE(ABORT, 'synthetic tombstone failure');
    END;
  `);

  const failed = h.control.deleteRecord(ownerReq({ opKey: 'atomic-forget', recordId: seeded.recordId }));
  assert.equal(failed.ok, false);

  // Everything is exactly as before the failed transaction.
  const after = h.repo.getRecord(seeded.recordId);
  assert.equal(after.state, before.state);
  assert.equal(after.gist, GIST);
  assert.equal(after.herWords, WORDS);
  assert.equal(h.repo.getTombstone(seeded.recordId), null);
  assert.equal(ftsRowCount(h.db, seeded.recordId), 1);
  assert.ok(h.indexer.search('渡鸦').hits.some((hit) => hit.recordId === seeded.recordId));
  assert.equal(h.repo.getIdempotency('atomic-forget'), null, 'the opKey placeholder also rolled back');
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_FORGOTTEN }).length, 0);

  h.db.exec('DROP TRIGGER block_tombstone_insert;');
  // The same opKey may be retried after the failure and now succeeds.
  const retried = h.control.deleteRecord(ownerReq({ opKey: 'atomic-forget', recordId: seeded.recordId }));
  assert.equal(retried.ok, true);
  assert.equal(retried.deletion_residual, 0);
  assert.equal(h.repo.getRecord(seeded.recordId).gist, '');
  assert.equal(ftsRowCount(h.db, seeded.recordId), 0);
});

// ---------------------------------------------------------------------------
// 5. a broken derived FTS table is dropped (fail closed), forget still
//    succeeds, and rebuild never resurrects the record.
// ---------------------------------------------------------------------------

test('M2-03: a broken FTS table is dropped instead of blocking cleanup; forget succeeds and rebuild stays clean', (t) => {
  const h = createHarness(t);
  const seeded = seedRecord(h, { key: 'broken-fts', gist: GIST, herWords: WORDS });
  h.indexer.catchUp();

  h.db.exec(`DROP TABLE ${RECORD_INDEX_FTS_TABLE}`);
  h.db.exec(`CREATE VIRTUAL TABLE ${RECORD_INDEX_FTS_TABLE} USING fts5(gist)`);
  assert.equal(
    h.db.prepare("SELECT name FROM sqlite_master WHERE name = 'record_index_fts'").get().name,
    RECORD_INDEX_FTS_TABLE,
  );

  const deleted = h.control.deleteRecord(ownerReq({ opKey: 'broken-fts-forget', recordId: seeded.recordId }));
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.equal(deleted.state, 'forgotten');
  assert.equal(deleted.deletion_residual, 0);
  assert.equal(deleted.ftsDropped, true);
  assert.equal(
    h.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'record_index_fts'").get().n,
    0,
  );
  assert.equal(h.repo.getRecord(seeded.recordId).gist, '');

  // With the derived table gone, search falls back to keyword + canonical hard
  // filters. The forgotten row is still invisible.
  const fallbackSearch = h.indexer.search('渡鸦');
  assert.equal(fallbackSearch.ok, true);
  assert.equal(fallbackSearch.hits.length, 0);
  assert.equal(fallbackSearch.backend, 'keyword');

  const rebuilt = h.indexer.rebuild();
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.indexed.includes(seeded.recordId), false);
  assert.equal(h.indexer.search('渡鸦').hits.length, 0);
  assert.equal(ftsRowCount(h.db, seeded.recordId), 0);
});

test('M2-03: forget works even if the indexer was never run, and a later rebuild still excludes the record', (t) => {
  const h = createHarness(t);
  const seeded = seedRecord(h, { key: 'never-indexed', gist: GIST, herWords: WORDS });
  assert.equal(
    h.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'record_index_fts'").get().n,
    0,
  );
  const deleted = h.control.deleteRecord(ownerReq({ opKey: 'never-indexed-forget', recordId: seeded.recordId }));
  assert.equal(deleted.ok, true);
  assert.equal(deleted.deletion_residual, 0);
  assert.equal(deleted.ftsRemoved, 0);
  assert.equal(deleted.ftsDropped, false);

  const rebuilt = h.indexer.rebuild();
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.indexed.includes(seeded.recordId), false);
  assert.equal(rebuilt.indexed.length, 0);
  assert.equal(h.indexer.search('渡鸦').hits.length, 0);
});

// ---------------------------------------------------------------------------
// 6. retract keeps the body + provenance/version chain, is not evidence again
// ---------------------------------------------------------------------------

test('M2-03: retract keeps body + version links (not a delete), hides it from recall/search; a later forget scrubs the body but keeps the links', (t) => {
  const h = createHarness(t);
  const a = seedRecord(h, { key: 'retract-a', gist: GIST, herWords: WORDS });
  const b = seedRecord(h, { key: 'retract-b', gist: BEE_GIST, herWords: BEE_WORDS });
  h.repo.updateRecord(b.recordId, { supersedes: a.recordId });
  h.repo.updateRecord(a.recordId, { supersededBy: b.recordId });
  h.indexer.catchUp();
  assert.ok(h.indexer.search('渡鸦').hits.some((hit) => hit.recordId === a.recordId));

  const retracted = h.control.retractRecord(ownerReq({ opKey: 'retract-a', recordId: a.recordId }));
  assert.equal(retracted.ok, true);
  assert.equal(retracted.changed, true);
  assert.equal(retracted.state, 'retracted');

  const row = h.repo.getRecord(a.recordId);
  assert.equal(row.state, 'retracted');
  assert.equal(row.gist, GIST, 'retract must not erase the body');
  assert.equal(row.herWords, WORDS);
  assert.equal(row.supersededBy, b.recordId, 'version chain survives retract');
  assert.equal(h.repo.getRecord(b.recordId).supersedes, a.recordId);
  assert.equal(h.repo.getTombstone(a.recordId), null);
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_RETRACTED }).length, 1);
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_FORGOTTEN }).length, 0);

  // Retracted is no longer a recall / read / index basis.
  assert.equal(h.recall.read(ownerReq({ id: a.recordId })), null);
  assert.equal(h.recall.recall(ownerReq({ query: '渡鸦', topK: 10 })).hits.some(
    (hit) => hit.record.id === a.recordId,
  ), false);
  assert.equal(h.indexer.search('渡鸦').hits.some((hit) => hit.recordId === a.recordId), false);
  const caught = h.indexer.catchUp();
  assert.equal(caught.ok, true);
  assert.equal(caught.removed.includes(a.recordId), true);
  assert.equal(h.indexer.rebuild().indexed.includes(a.recordId), false);
  assert.equal(h.indexer.rebuild().indexed.includes(b.recordId), true);
  assert.equal(h.control.whyRemembered(ownerReq({ recordId: a.recordId })).ok, true,
    'retract keeps the provenance chain visible to the owner');

  // Forget after retract: body goes, tombstones and version ids stay.
  const forgotten = h.control.deleteRecord(ownerReq({ opKey: 'retract-then-forget', recordId: a.recordId }));
  assert.equal(forgotten.ok, true);
  assert.equal(forgotten.deletion_residual, 0);
  const final = h.repo.getRecord(a.recordId);
  assert.equal(final.state, 'forgotten');
  assert.equal(final.gist, '');
  assert.equal(final.herWords, null);
  assert.equal(final.supersededBy, b.recordId);
  assert.ok(h.repo.getTombstone(a.recordId));
  assert.equal(h.repo.getRecord(b.recordId).supersedes, a.recordId);
});

// ---------------------------------------------------------------------------
// 7. vector-candidate guard: tombstone check in canonical, plus DNM hard filter
// ---------------------------------------------------------------------------

test('M2-03: vector candidates must re-check canonical tombstone/state (sqlite-vec unavailable => FTS5+keyword fallback)', (t) => {
  const h = createHarness(t);
  const live = seedRecord(h, { key: 'vec-live', gist: BEE_GIST, herWords: BEE_WORDS });
  const doomed = seedRecord(h, { key: 'vec-doomed', gist: GIST, herWords: WORDS });
  const retracted = seedRecord(h, { key: 'vec-retracted', gist: `${GIST} 撤回版`, herWords: `${WORDS} 撤回` });
  h.control.retractRecord(ownerReq({ opKey: 'vec-retract', recordId: retracted.recordId }));
  h.control.deleteRecord(ownerReq({ opKey: 'vec-forget', recordId: doomed.recordId }));

  const out = h.cleanup.filterVectorCandidates([
    doomed.recordId,
    live.recordId,
    retracted.recordId,
    'no-such-record',
  ]);
  assert.deepEqual(out.visible, [live.recordId]);
  const reasons = Object.fromEntries(out.filtered.map((item) => [item.recordId, item.reason]));
  assert.equal(reasons[doomed.recordId], 'tombstone');
  assert.equal(reasons[retracted.recordId], 'state:retracted');
  assert.equal(reasons['no-such-record'], 'missing');
  assert.equal(out.vector.available, false);
  assert.equal(out.vector.fallback, 'fts5+keyword');
  assert.equal(out.checked, 4);

  // The pure function agrees and needs no service instance.
  const pure = filterVectorCandidateIds(h.repo, [doomed.recordId, live.recordId], { now: NOW });
  assert.deepEqual(pure.visible, [live.recordId]);

  // DoNotMention also hard-blocks a candidate (M15-07 shared matcher).
  const added = h.control.addDoNotMention(ownerReq({
    opKey: 'vec-dnm',
    scope: OWNER_DESK,
    target: { kind: 'record', ref: live.recordId },
    source: 'owner',
  }));
  assert.equal(added.ok, true, JSON.stringify(added));
  const afterDnm = h.cleanup.filterVectorCandidates([doomed.recordId, live.recordId]);
  assert.deepEqual(afterDnm.visible, []);
  assert.equal(afterDnm.filtered.find((item) => item.recordId === live.recordId).reason, 'do-not-mention');

  const report = h.cleanup.deletionResidual(doomed.recordId, { bodyTexts: [GIST, WORDS] });
  assert.equal(report.residual, 0);
  assert.equal(report.vector.checked, true);
  assert.equal(report.vector.visible, false);
  assert.equal(report.vector.available, false);
  assert.equal(report.vector.fallback, 'fts5+keyword');
});

// ---------------------------------------------------------------------------
// 8. deletion_residual is an actual detector, not a constant 0
// ---------------------------------------------------------------------------

test('M2-03: deletion_residual detects a leftover copy on every searchable surface and returns to 0 once removed', (t) => {
  const h = createHarness(t);
  const seeded = seedRecord(h, { key: 'residual', gist: GIST, herWords: WORDS });
  h.indexer.catchUp();

  const before = h.cleanup.deletionResidual(seeded.recordId, { bodyTexts: [GIST, WORDS] });
  assert.ok(before.residual > 0);
  assert.ok(before.checks.canonical > 0);
  assert.ok(before.checks.fts > 0);
  assert.ok(before.checks.indexSearch > 0);

  assert.equal(h.control.deleteRecord(ownerReq({ opKey: 'residual-forget', recordId: seeded.recordId })).ok, true);
  let report = h.cleanup.deletionResidual(seeded.recordId, { bodyTexts: [GIST, WORDS] });
  assert.equal(report.residual, 0);

  // 1) a manual audit note leak
  h.repo.insertAudit({
    id: 'bad-audit-leak',
    at: NOW,
    actor: 'test',
    action: 'test_leak',
    objectType: 'test',
    objectId: seeded.recordId,
    beforeHash: null,
    afterHash: null,
    policyVersion: 'v1.1',
    note: `oops ${GIST}`,
  });
  report = h.cleanup.deletionResidual(seeded.recordId, { bodyTexts: [GIST, WORDS] });
  assert.equal(report.checks.audit, 1);
  assert.ok(report.residual > 0);
  h.db.prepare("DELETE FROM am_audit WHERE id = 'bad-audit-leak'").run();

  // 2) a manual receipt leak
  h.db.prepare(
    `INSERT INTO am_idempotency (op_key, method, payload_hash, result_json, created_at)
     VALUES ('bad-receipt-leak', 'test', 'hash', ?, ?)`,
  ).run(JSON.stringify({ recordId: seeded.recordId, gist: GIST }), NOW);
  report = h.cleanup.deletionResidual(seeded.recordId, { bodyTexts: [GIST, WORDS] });
  assert.equal(report.checks.receipts, 1);
  assert.ok(report.residual > 0);
  h.db.prepare("DELETE FROM am_idempotency WHERE op_key = 'bad-receipt-leak'").run();

  // 3) a manual meta (e.g. stale sensitive-card draft) leak
  h.repo.setMeta('test_leak_meta', JSON.stringify({ preview: WORDS }));
  report = h.cleanup.deletionResidual(seeded.recordId, { bodyTexts: [GIST, WORDS] });
  assert.equal(report.checks.meta, 1);
  assert.ok(report.residual > 0);
  h.repo.setMeta('test_leak_meta', '');

  // 4) a ghost FTS row (as if an old post-commit indexer left it behind)
  h.db.prepare(
    `INSERT INTO ${RECORD_INDEX_FTS_TABLE} (record_id, gist, her_words, grams) VALUES (?, ?, ?, ?)`,
  ).run(seeded.recordId, GIST, WORDS, indexGrams(`${GIST} ${WORDS}`));
  report = h.cleanup.deletionResidual(seeded.recordId, { bodyTexts: [GIST, WORDS] });
  assert.ok(report.checks.fts >= 1);
  assert.ok(report.residual > 0);
  assert.equal(removeRecordFromFts(h.db, seeded.recordId).removed, 1);

  // 5) a live visibility probe reporting the id also counts
  report = h.cleanup.deletionResidual(seeded.recordId, {
    bodyTexts: [GIST, WORDS],
    probe: () => false,
  });
  assert.equal(report.checks.visibility, 0);
  report = h.cleanup.deletionResidual(seeded.recordId, {
    bodyTexts: [GIST, WORDS],
    probe: () => true,
  });
  assert.equal(report.checks.visibility, 1);
  assert.ok(report.residual > 0);

  report = h.cleanup.deletionResidual(seeded.recordId, { bodyTexts: [GIST, WORDS] });
  assert.equal(report.residual, 0);
  assert.equal(report.deletion_residual, 0);

  // The exported pure function sees the same clean state.
  assert.equal(
    measureDeletionResidual(h.repo, seeded.recordId, { bodyTexts: [GIST, WORDS] }).residual,
    0,
  );
});

// ---------------------------------------------------------------------------
// 9. legacy forgotten rows: repair via repeat forget and via scrubLegacyForgotten
// ---------------------------------------------------------------------------

test('M2-03: rows forgotten before this change (body + FTS still present) are scrubbed by a repeated forget or scrubLegacyForgotten', (t) => {
  const h = createHarness(t);
  const legacy = seedRecord(h, { key: 'legacy', gist: GIST, herWords: WORDS });
  h.indexer.catchUp();
  // Simulate a DB written by the M1 forget path: state=forgotten + tombstone,
  // body untouched, FTS row untouched.
  h.db.prepare("UPDATE am_record SET state = 'forgotten' WHERE id = ?").run(legacy.recordId);
  h.repo.insertTombstone({
    recordId: legacy.recordId,
    action: 'forget',
    at: NOW,
    reasonHash: null,
  });
  assert.equal(h.repo.getRecord(legacy.recordId).gist, GIST);
  assert.equal(ftsRowCount(h.db, legacy.recordId), 1);

  const auditsBefore = h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_FORGOTTEN }).length;
  const repaired = h.control.deleteRecord(ownerReq({ opKey: 'legacy-forget-again', recordId: legacy.recordId }));
  assert.equal(repaired.ok, true);
  assert.equal(repaired.changed, true);
  assert.equal(repaired.deletion_residual, 0);
  assert.equal(h.repo.getRecord(legacy.recordId).gist, '');
  assert.equal(h.repo.getRecord(legacy.recordId).herWords, null);
  assert.equal(ftsRowCount(h.db, legacy.recordId), 0);
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_FORGOTTEN }).length, auditsBefore,
    'the repair path is idempotent and does not add a second forget audit');

  // Another legacy row: explicit repair scan (no control call, no tombstone).
  const legacy2 = seedRecord(h, { key: 'legacy2', gist: BEE_GIST, herWords: BEE_WORDS });
  h.indexer.catchUp();
  h.db.prepare("UPDATE am_record SET state = 'forgotten' WHERE id = ?").run(legacy2.recordId);
  const swept = h.cleanup.scrubLegacyForgotten();
  assert.equal(swept.ok, true);
  assert.deepEqual(swept.scrubbed, [legacy2.recordId]);
  assert.equal(h.repo.getRecord(legacy2.recordId).gist, '');
  assert.equal(h.repo.getRecord(legacy2.recordId).herWords, null);
  assert.equal(ftsRowCount(h.db, legacy2.recordId), 0);
  assert.equal(h.indexer.search('蜜蜂').hits.length, 0);

  // A second sweep is a no-op.
  const again = h.cleanup.scrubLegacyForgotten();
  assert.equal(again.scrubbedCount, 0);
  assert.equal(again.ftsRemoved, 0);
});

// ---------------------------------------------------------------------------
// 10. backup rotation (temp files only)
// ---------------------------------------------------------------------------

test('M2-03: backup rotation keeps the newest N within maxAgeDays and never touches unrelated files', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'associative-memory-m2-03-rotate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const nowMs = Date.parse(NOW);
  const put = (name, ageDays, content = name) => {
    const file = path.join(dir, name);
    writeFileSync(file, content, 'utf8');
    const stamp = new Date(nowMs - ageDays * 86_400_000);
    utimesSync(file, stamp, stamp);
    return file;
  };

  put('associative-memory-backup-a.sqlite', 1);
  put('associative-memory-backup-b.sqlite', 2);
  put('associative-memory-backup-c.sqlite', 3);
  put('associative-memory-backup-d.sqlite', 40);
  put('notes.txt', 0, 'do not delete me');
  put('other-backup.sqlite', 0, 'do not delete me either');

  const dry = rotateBackupFiles({ directory: dir, keep: 2, maxAgeDays: 30, now: NOW, dryRun: true });
  assert.equal(dry.ok, true);
  assert.deepEqual([...dry.kept].sort(), ['associative-memory-backup-a.sqlite', 'associative-memory-backup-b.sqlite']);
  assert.deepEqual([...dry.removed].sort(), ['associative-memory-backup-c.sqlite', 'associative-memory-backup-d.sqlite']);
  assert.equal(existsSync(path.join(dir, 'associative-memory-backup-c.sqlite')), true, 'dryRun does not delete');

  const result = rotateBackupFiles({ directory: dir, keep: 2, maxAgeDays: 30, now: NOW });
  assert.equal(result.ok, true);
  assert.deepEqual([...result.kept].sort(), ['associative-memory-backup-a.sqlite', 'associative-memory-backup-b.sqlite']);
  const names = readdirSync(dir).sort();
  assert.deepEqual(names, [
    'associative-memory-backup-a.sqlite',
    'associative-memory-backup-b.sqlite',
    'notes.txt',
    'other-backup.sqlite',
  ]);

  // Age-only removal: a backup inside the count window but older than the
  // retention age still goes.
  const aged = mkdtempSync(path.join(os.tmpdir(), 'associative-memory-m2-03-aged-'));
  t.after(() => rmSync(aged, { recursive: true, force: true }));
  for (const [name, age] of [['associative-memory-backup-new.sqlite', 1], ['associative-memory-backup-old.sqlite', 45]]) {
    const file = path.join(aged, name);
    writeFileSync(file, 'x', 'utf8');
    const stamp = new Date(nowMs - age * 86_400_000);
    utimesSync(file, stamp, stamp);
  }
  const agedResult = rotateBackupFiles({ directory: aged, keep: 5, maxAgeDays: 30, now: NOW });
  assert.equal(agedResult.ok, true);
  assert.deepEqual(agedResult.kept, ['associative-memory-backup-new.sqlite']);
  assert.deepEqual(agedResult.removed, ['associative-memory-backup-old.sqlite']);

  // Invalid arguments are result objects, not silent deletes.
  assert.equal(rotateBackupFiles({ directory: dir, keep: -1 }).ok, false);
  assert.equal(rotateBackupFiles({ directory: path.join(dir, 'missing-dir'), keep: 1 }).ok, false);
});

// ---------------------------------------------------------------------------
// 11. createBackup: owner only, consistent SQLite copy, retention rotation;
//     a pre-forget backup keeps its old body until rotated (not "instant 0").
// ---------------------------------------------------------------------------

function readBackupRecord(file, recordId) {
  const db = openDb(file);
  try {
    return db.prepare('SELECT * FROM am_record WHERE id = ?').get(recordId);
  } finally {
    closeDb(db);
  }
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

test('M2-03: createBackup is owner-gated, produces a valid SQLite snapshot, rotates by retention, and never claims old backups are instantly empty', (t) => {
  const h = createHarness(t, { file: true });
  const backupDir = mkdtempSync(path.join(os.tmpdir(), 'associative-memory-m2-03-backups-'));
  t.after(() => rmSync(backupDir, { recursive: true, force: true }));
  const seeded = seedRecord(h, { key: 'backup', gist: GIST, herWords: WORDS });
  h.indexer.catchUp();

  const denied = h.cleanup.createBackup({
    sessionId: 'desk-1',
    context: { channelId: 'group:g1' },
    directory: backupDir,
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'NOT_OWNER');
  assert.equal(readdirSync(backupDir).length, 0);

  const first = h.cleanup.createBackup({ ...ownerReq(), directory: backupDir, keep: 5 });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(existsSync(first.file), true);
  assert.match(first.sha256, /^[0-9a-f]{64}$/);
  assert.equal(first.sha256, sha256File(first.file));
  assert.ok(first.bytes > 0);
  const oldRow = readBackupRecord(first.file, seeded.recordId);
  assert.equal(oldRow.gist, GIST, 'a backup taken before forget is expected to hold the then-live body');
  assert.notEqual(oldRow.state, 'forgotten');

  // Forget, then take a new backup: the new one is already clean.
  const forgotten = h.control.deleteRecord(ownerReq({ opKey: 'backup-forget', recordId: seeded.recordId }));
  assert.equal(forgotten.ok, true);
  const second = h.cleanup.createBackup({ ...ownerReq(), directory: backupDir, keep: 5 });
  assert.equal(second.ok, true);
  const newRow = readBackupRecord(second.file, seeded.recordId);
  assert.equal(newRow.state, 'forgotten');
  assert.equal(newRow.gist, '');
  assert.equal(newRow.her_words, null);

  // Retention has not yet expired the pre-forget backup: we do NOT claim
  // backups are instantly zero. Only rotation removes it.
  assert.equal(existsSync(first.file), true);
  const listedBefore = h.cleanup.listBackups({ directory: backupDir });
  assert.equal(listedBefore.ok, true);
  assert.equal(listedBefore.backups.length, 2);
  assert.equal(readBackupRecord(first.file, seeded.recordId).gist, GIST);

  const rotated = h.cleanup.rotateBackups({ ...ownerReq(), directory: backupDir, keep: 1, maxAgeDays: 30 });
  assert.equal(rotated.ok, true);
  assert.equal(existsSync(first.file), false, 'the old backup is gone after retention rotation');
  assert.equal(existsSync(second.file), true);
  assert.equal(h.cleanup.listBackups({ directory: backupDir }).backups.length, 1);

  // rotateBackups is owner-gated too.
  const deniedRotate = h.cleanup.rotateBackups({
    sessionId: 'desk-1',
    context: { channelId: 'group:g1' },
    directory: backupDir,
    keep: 0,
  });
  assert.equal(deniedRotate.ok, false);
  assert.equal(deniedRotate.code, 'NOT_OWNER');
  assert.equal(existsSync(second.file), true);
});

// ---------------------------------------------------------------------------
// 12. owner export: owner-only, redacted, no DNM / forgotten records
// ---------------------------------------------------------------------------

test('M2-03: exportData is owner-only, excludes forgotten + DoNotMention records, and redacts PII / sensitive bodies by default', (t) => {
  const h = createHarness(t);
  // Plain write-flow record: proves normal (non-sensitive) records are exported.
  const plain = seedRecord(h, { key: 'export-plain', gist: '晴天适合散步', herWords: '今天风很轻，想出去走走' });
  // Direct canonical inserts keep the synthetic PII / health / DNM fixtures out
  // of the M1-07 sensitive-card staging path (that path is tested elsewhere).
  const normal = insertRawRecord(h.repo, 'record-export-pii', {
    gist: '渡鸦联络 raven@example.com 电话 13800138000 文件 C:\\Users\\fish\\secret.txt token sk-abcdefghijklmnop',
    herWords: '原话里有 api_key=sk-abcdefghijklmnop 和 https://example.com/a?token=zzz',
    sensitivity: 'none',
    state: 'active',
  });
  const secret = insertRawRecord(h.repo, 'record-sensitive-export', {
    gist: '她的健康状况细节：长期失眠 90 天 【sensitive-body-唯一】',
    herWords: '她说她最近睡不着 【sensitive-words-唯一】',
    sensitivity: 'health',
    state: 'active',
  });
  const dnm = insertRawRecord(h.repo, 'record-export-dnm', {
    gist: BEE_GIST,
    herWords: BEE_WORDS,
    sensitivity: 'none',
  });
  const forgotten = seedRecord(h, { key: 'export-forgotten', gist: GIST, herWords: WORDS });
  h.control.deleteRecord(ownerReq({ opKey: 'export-forget', recordId: forgotten.recordId }));
  const added = h.control.addDoNotMention(ownerReq({
    opKey: 'export-dnm-add',
    scope: OWNER_DESK,
    target: { kind: 'record', ref: dnm.id },
    source: 'owner',
  }));
  assert.equal(added.ok, true);

  const denied = h.cleanup.exportData({
    sessionId: 'desk-1',
    context: { channelId: 'group:g1' },
    recordIds: [normal.id],
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'NOT_OWNER');
  assert.deepEqual(denied.records, []);

  const out = h.cleanup.exportData(ownerReq());
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.format, EXPORT_FORMAT);
  assert.equal(out.redacted, true);
  const ids = out.records.map((record) => record.id);
  assert.equal(ids.includes(plain.recordId), true);
  assert.equal(ids.includes(normal.id), true);
  assert.equal(ids.includes(secret.id), true);
  assert.equal(ids.includes(dnm.id), false, 'DNM records never leave through export');
  assert.equal(ids.includes(forgotten.recordId), false, 'forgotten records never leave through export');
  assert.equal(out.counts.omittedForgotten, 1);
  assert.equal(out.counts.omittedDoNotMention, 1);

  const text = JSON.stringify(out);
  assert.equal(text.includes('晴天适合散步'), true);
  assert.equal(text.includes(GIST), false);
  assert.equal(text.includes(WORDS), false);
  assert.equal(text.includes(BEE_GIST), false);
  assert.equal(text.includes('raven@example.com'), false);
  assert.equal(text.includes('13800138000'), false);
  assert.equal(text.includes('C:\\\\Users\\\\fish\\\\secret.txt'), false);
  assert.equal(text.includes('sk-abcdefghijklmnop'), false);
  assert.equal(text.includes('token=zzz'), false);
  assert.equal(text.includes('[redacted:email]'), true);
  assert.equal(text.includes('[redacted:phone]'), true);
  assert.equal(text.includes('[redacted:path]'), true);

  const secretOut = out.records.find((record) => record.id === secret.id);
  assert.equal(secretOut.gist, '[redacted:sensitive]');
  assert.equal(secretOut.herWords, '[redacted:sensitive]');
  assert.equal(text.includes('长期失眠'), false);
  assert.equal(text.includes('睡不着'), false);

  // `redact:false` is the explicit owner-only full export.
  const full = h.cleanup.exportData({ ...ownerReq(), redact: false });
  assert.equal(full.ok, true);
  assert.equal(full.redacted, false);
  assert.equal(full.records.find((record) => record.id === normal.id).gist.includes('raven@example.com'), true);
  assert.equal(full.records.find((record) => record.id === secret.id).gist.includes('长期失眠'), true);
  assert.equal(full.records.some((record) => record.id === forgotten.recordId), false);

  // recordIds narrows the export and still passes through the same gates.
  const narrowed = h.cleanup.exportData({ ...ownerReq(), recordIds: [normal.id, forgotten.recordId, dnm.id] });
  assert.equal(narrowed.ok, true);
  assert.deepEqual(narrowed.records.map((record) => record.id), [normal.id]);

  // The pure redaction helper is deterministic.
  assert.equal(redactExportText('mail a@b.co'), 'mail [redacted:email]');
  assert.equal(redactExportText(null), null);
});

// ---------------------------------------------------------------------------
// 13. migration 002: in-place am_record rebuild keeps data + FKs and relaxes
//     ONLY the forgotten body checks.
// ---------------------------------------------------------------------------

test('M2-03: an anchor record can be forgotten too: gist is erased while the anchor provenance pointer (not body) stays', (t) => {
  const h = createHarness(t);
  const anchor = h.write.recordAnchor({
    opKey: 'anchor-cleanup-write',
    anchorKind: 'preference',
    gist: '主人说别用太多术语 【anchor-body-唯一】',
    anchorSourceRef: 'owner-message:42',
    ownerConfirmed: true,
    reviewAt: '2027-01-26T04:00:00.000Z',
  });
  assert.equal(anchor.ok, true, JSON.stringify(anchor));
  h.indexer.catchUp();
  assert.ok(h.indexer.search('术语').hits.some((hit) => hit.recordId === anchor.recordId));

  const deleted = h.control.deleteRecord(ownerReq({ opKey: 'anchor-cleanup-forget', recordId: anchor.recordId }));
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.equal(deleted.deletion_residual, 0);
  const row = h.repo.getRecord(anchor.recordId);
  assert.equal(row.state, 'forgotten');
  assert.equal(row.gist, '');
  assert.equal(row.herWords, null);
  assert.equal(row.anchorSourceRef, 'owner-message:42', 'provenance pointer is an id, not the record body');
  assert.equal(ftsRowCount(h.db, anchor.recordId), 0);
  assert.equal(h.recall.read(ownerReq({ id: anchor.recordId })), null);
  assert.equal(h.recall.recall(ownerReq({ query: '术语', topK: 10 })).hits.length, 0);
});

test('M2-03: migration 002 upgrades a populated 001 DB in place, keeps rows/FKs, and only forgotten rows may have empty gist / null her_words', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'associative-memory-m2-03-mig-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const only001 = path.join(dir, 'migrations-001');
  mkdirSync(only001);
  copyFileSync(
    path.join(process.cwd(), 'migrations', '001_initial.sql'),
    path.join(only001, '001_initial.sql'),
  );
  const db = openDb(path.join(dir, 'memory.sqlite'));
  try {
    assert.deepEqual(applyMigrations(db, { migrationsDir: only001 }), { applied: [1], schemaVersion: 1 });
    // Populate the pre-003 schema (fm_*) directly so 002 upgrades live rows
    // and 003 renames them in the same test.
    const insertLegacyRecord = db.prepare(`INSERT INTO fm_record
      (id, gist, her_words, confidence, state, valid_from, last_touched_at, policy_version, created_at, updated_at)
      VALUES (?, ?, ?, 0.5, ?, ?, ?, 'v1.1', ?, ?)`);
    insertLegacyRecord.run('r-active', '仍活着的记录', '仍活着的原话', 'active', NOW, NOW, NOW, NOW);
    insertLegacyRecord.run('r-old-forgotten', GIST, WORDS, 'forgotten', NOW, NOW, NOW, NOW);
    db.prepare('INSERT INTO fm_tombstone (record_id, action, at, reason_hash) VALUES (?, ?, ?, ?)')
      .run('r-old-forgotten', 'forget', NOW, null);
    db.prepare(`INSERT INTO fm_touch
      (id, record_id, via, success, attestation, at, op_key, source_ref, created_at, updated_at)
      VALUES (?, ?, 'explore', 0, 'self_report', ?, ?, NULL, ?, ?)`)
      .run('touch-mig', 'r-active', NOW, 'mig-touch-op', NOW, NOW);

    assert.deepEqual(applyMigrations(db), { applied: [2, 3], schemaVersion: 3 });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM am_record').get().n, 2);
    assert.equal(db.prepare("SELECT gist FROM am_record WHERE id = 'r-active'").get().gist, '仍活着的记录');
    assert.equal(db.prepare("SELECT gist FROM am_record WHERE id = 'r-old-forgotten'").get().gist, GIST,
      'the migration copies old rows; scrubLegacyForgotten handles pre-M2-03 forgotten bodies');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM am_tombstone WHERE record_id = 'r-old-forgotten'").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM am_touch WHERE id = 'touch-mig'").get().n, 1);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map((row) => row.integrity_check), ['ok']);
    const fmTables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'am_%'",
    ).all();
    assert.equal(fmTables.length, 16, 'migration must not add canonical tables');
    const indexes = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'am_record' AND sql IS NOT NULL ORDER BY name",
    ).all().map((row) => row.name);
    assert.deepEqual(indexes, [
      'idx_am_record_anchor_kind_review',
      'idx_am_record_entry_state_curiosity_touched',
      'idx_am_record_from_question',
      'idx_am_record_state_expires',
    ]);

    // CHECKs still enforce non-empty bodies for non-forgotten rows...
    assert.throws(
      () => db.prepare("UPDATE am_record SET gist = '' WHERE id = 'r-active'").run(),
      /CHECK constraint failed/,
    );
    assert.throws(
      () => db.prepare("UPDATE am_record SET her_words = NULL WHERE id = 'r-active'").run(),
      /CHECK constraint failed/,
    );
    // ...but a forgotten row may be scrubbed (state + body in one UPDATE).
    db.prepare("UPDATE am_record SET state = 'forgotten', gist = '', her_words = NULL WHERE id = 'r-active'").run();
    assert.equal(db.prepare("SELECT gist FROM am_record WHERE id = 'r-active'").get().gist, '');
    // A brand-new forgotten row with an empty body is valid; an active one is not.
    db.prepare(`INSERT INTO am_record
      (id, entry, gist, her_words, confidence, state, valid_from, last_touched_at, policy_version, created_at, updated_at)
      VALUES ('r-new-forgotten', 'curiosity', '', NULL, 0.5, 'forgotten', ?, ?, 'v1.1', ?, ?)`)
      .run(NOW, NOW, NOW, NOW);
    assert.throws(() => db.prepare(`INSERT INTO am_record
      (id, entry, gist, her_words, confidence, state, valid_from, last_touched_at, policy_version, created_at, updated_at)
      VALUES ('r-bad-active', 'curiosity', '', NULL, 0.5, 'active', ?, ?, 'v1.1', ?, ?)`)
      .run(NOW, NOW, NOW, NOW), /CHECK constraint failed/);
    // FK RESTRICT still holds for child rows.
    assert.throws(
      () => db.prepare("DELETE FROM am_record WHERE id = 'r-old-forgotten'").run(),
      /FOREIGN KEY constraint failed/,
    );
  } finally {
    closeDb(db);
  }
});

// ---------------------------------------------------------------------------
// 16. short-body residual scanner: token-aware free-text matching, not a
//     whole-JSON substring scan (BH-R6-7 regression)
// ---------------------------------------------------------------------------

test('M2-03: a one-character body gives deletion_residual 0 after forget (ids/hashes/enum notes do not match), while a real free-text leak is still caught', (t) => {
  const h = createHarness(t);
  insertRawRecord(h.repo, 'short-body-record', { gist: 'a', herWords: 'b' });
  const deleted = h.control.deleteRecord(ownerReq({
    opKey: 'short-body-forget',
    recordId: 'short-body-record',
  }));
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.equal(deleted.deletion_residual, 0);
  assert.equal(h.repo.getRecord('short-body-record').gist, '');
  assert.equal(h.repo.getRecord('short-body-record').herWords, null);

  let report = h.cleanup.deletionResidual('short-body-record', { bodyTexts: ['a', 'b'] });
  assert.equal(report.residual, 0, JSON.stringify(report.checks));
  assert.deepEqual(report.checks, {
    canonical: 0,
    fts: 0,
    vector: 0,
    receipts: 0,
    audit: 0,
    meta: 0,
    indexSearch: 0,
  });

  // A real leak of the one-character body in a free-text audit note is still
  // detected — the scanner only ignores identifier/hash incidental matches.
  h.repo.insertAudit({
    id: 'short-body-audit-leak',
    at: NOW,
    actor: 'test',
    action: 'test_short_leak',
    objectType: 'test',
    objectId: 'short-body-record',
    beforeHash: null,
    afterHash: null,
    policyVersion: 'v1.1',
    note: 'oops a',
  });
  report = h.cleanup.deletionResidual('short-body-record', { bodyTexts: ['a', 'b'] });
  assert.equal(report.checks.audit, 1);
  assert.ok(report.residual > 0);

  h.db.prepare("DELETE FROM am_audit WHERE id = 'short-body-audit-leak'").run();
  report = h.cleanup.deletionResidual('short-body-record', { bodyTexts: ['a', 'b'] });
  assert.equal(report.residual, 0);
});
