import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, applyMigrations, closeDb } from '../src/storage/sqlite.mjs';

// All timestamps are fixed literals. Only synthetic, placeholder rows in
// os.tmpdir() databases are used; no real fish data or real provider path is read.
const TS = '2026-12-27T00:00:00.000Z';
const LATER = '2026-12-27T01:00:00.000Z';
const TTL = '2026-12-28T00:00:00.000Z';

const CANONICAL_TABLES = [
  'aw_appraisal',
  'aw_association_edge',
  'aw_audit',
  'aw_contradiction',
  'aw_do_not_mention',
  'aw_encounter',
  'aw_evidence',
  'aw_idempotency',
  'aw_inquiry',
  'aw_interest',
  'aw_meta',
  'aw_question',
  'aw_record',
  'aw_record_evidence',
  'aw_tombstone',
  'aw_touch',
];

const EXPECTED_COLUMNS = {
  aw_meta: ['key', 'value'],
  aw_interest: [
    'id', 'her_words', 'why_interesting', 'from_event_ids', 'state', 'seen_at',
    'reopened_from', 'created_at', 'updated_at',
  ],
  aw_question: [
    'id', 'interest_id', 'text', 'her_words', 'gap', 'expected_info_gain',
    'learnability', 'cost', 'why_now', 'origin', 'origin_ref', 'state', 'ask_count',
    'last_shown_turn_id', 'next_review_at', 'created_at', 'updated_at',
  ],
  aw_inquiry: [
    'id', 'question_id', 'trigger', 'state', 'budget', 'used', 'steps',
    'policy_version', 'started_at', 'ended_at', 'stop_reason', 'created_at', 'updated_at',
  ],
  aw_evidence: [
    'id', 'question_id', 'inquiry_id', 'kind', 'url', 'title', 'quote', 'accessed_at',
    'verification', 'snapshot_hash', 'snapshot_ref', 'source_ref', 'credibility',
    'stale_at', 'supersedes', 'state', 'created_at', 'updated_at',
  ],
  aw_appraisal: [
    'id', 'question_id', 'inquiry_id', 'record_id', 'at', 'her_words', 'curious',
    'resolved', 'scores', 'decision', 'candidate', 'confidence_after', 'source',
    'created_at', 'updated_at',
  ],
  aw_record: [
    'id', 'kind', 'entry', 'domain', 'gist', 'her_words', 'anchor_kind',
    'anchor_source_ref', 'owner_confirmed', 'review_at', 'pinned', 'paused',
    'sensitivity', 'from_question_id', 'confidence', 'importance', 'storage_strength',
    'retrieval_strength', 'state', 'valid_from', 'valid_to', 'expires_at', 'supersedes',
    'superseded_by', 'scope', 'proposition_id', 'curiosity_state', 'last_touched_at',
    'touch_count', 'touch_kinds', 'downgraded_at', 'policy_version', 'created_at',
    'learned_at', 'updated_at',
  ],
  aw_record_evidence: ['record_id', 'evidence_id'],
  aw_touch: [
    'id', 'record_id', 'question_id', 'inquiry_id', 'evidence_id', 'via', 'success',
    'attestation', 'at', 'op_key', 'source_ref', 'created_at', 'updated_at',
  ],
  aw_contradiction: [
    'id', 'question_id', 'state', 'resolution', 'follow_up_question_id', 'detected_at',
    'record_ids', 'evidence_ids', 'created_at', 'updated_at',
  ],
  aw_association_edge: [
    'id', 'from_record_id', 'to_record_id', 'relation', 'why', 'strength',
    'co_activation_count', 'last_activated_at', 'created_at', 'updated_at',
  ],
  aw_encounter: [
    'id', 'source_kind', 'source_ref', 'occurred_at', 'observed_cue', 'context_snippet',
    'entity_keys', 'novelty_signal', 'state', 'ttl_at', 'created_at', 'updated_at',
  ],
  aw_do_not_mention: [
    'id', 'scope', 'target', 'source', 'created_at', 'expires_at', 'state',
    'revoked_at', 'updated_at',
  ],
  aw_idempotency: ['op_key', 'method', 'payload_hash', 'result_json', 'created_at'],
  aw_audit: [
    'id', 'at', 'actor', 'action', 'object_type', 'object_id', 'before_hash',
    'after_hash', 'policy_version', 'note',
  ],
  aw_tombstone: ['record_id', 'action', 'at', 'reason_hash'],
};

const EXPECTED_INDEXES = [
  'idx_aw_interest_state',
  'uq_aw_question_live_per_interest',
  'idx_aw_question_interest_state',
  'idx_aw_question_state_review',
  'idx_aw_inquiry_question_started',
  'idx_aw_evidence_question_state',
  'idx_aw_appraisal_question_at',
  'idx_aw_record_entry_state_curiosity_touched',
  'idx_aw_record_anchor_kind_review',
  'idx_aw_record_from_question',
  'idx_aw_record_state_expires',
  'idx_aw_record_evidence_evidence',
  'uq_aw_touch_op_key',
  'idx_aw_touch_record_at',
  'idx_aw_touch_record_success_at',
  'idx_aw_contradiction_state_detected',
  'uq_aw_association_edge_triple',
  'idx_aw_association_edge_from',
  'idx_aw_association_edge_to',
  'idx_aw_encounter_state_ttl',
  'idx_aw_do_not_mention_scope_state_expires',
  'idx_aw_idempotency_method_created',
  'idx_aw_audit_at',
  'idx_aw_audit_object',
];

function tempDb(t, { migrate = true } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'assoc-weave-m1-01-'));
  const file = path.join(dir, 'memory.sqlite');
  const state = { dir, file, db: openDb(file), firstApply: null };
  if (migrate) state.firstApply = applyMigrations(state.db);
  t.after(() => {
    closeDb(state.db);
    rmSync(dir, { recursive: true, force: true });
  });
  return state;
}

function insertRow(db, table, row) {
  const columns = Object.keys(row);
  const sql = `INSERT INTO ${table} (${columns.map((column) => `"${column}"`).join(', ')}) `
    + `VALUES (${columns.map(() => '?').join(', ')})`;
  return db.prepare(sql).run(...columns.map((column) => row[column]));
}

function addInterest(db, id = 'i1', overrides = {}) {
  return insertRow(db, 'aw_interest', {
    id,
    her_words: '她原样说出的好奇',
    why_interesting: '为什么这个值得好奇',
    from_event_ids: '[]',
    state: 'open',
    seen_at: TS,
    created_at: TS,
    updated_at: TS,
    ...overrides,
  });
}

function addQuestion(db, id = 'q1', interestId = 'i1', overrides = {}) {
  return insertRow(db, 'aw_question', {
    id,
    interest_id: interestId,
    text: '一个待查的问题',
    her_words: '她的原话',
    gap: JSON.stringify({ known: [], missing: '还缺的那部分', guesses: [] }),
    why_now: '这一轮想问',
    origin: 'conversation',
    state: 'open',
    ask_count: 0,
    created_at: TS,
    updated_at: TS,
    ...overrides,
  });
}

function addInquiry(db, id = 'inq1', questionId = 'q1', overrides = {}) {
  return insertRow(db, 'aw_inquiry', {
    id,
    question_id: questionId,
    trigger: 'manual',
    state: 'created',
    policy_version: 'v1.1',
    started_at: TS,
    created_at: TS,
    updated_at: TS,
    ...overrides,
  });
}

function addEvidence(db, id = 'ev1', questionId = 'q1', inquiryId = 'inq1', overrides = {}) {
  return insertRow(db, 'aw_evidence', {
    id,
    question_id: questionId,
    inquiry_id: inquiryId,
    kind: 'web',
    url: 'https://example.test/page',
    title: 'Example page',
    quote: '逐字引文',
    accessed_at: TS,
    verification: 'attested_by_her',
    credibility: 0.5,
    state: 'active',
    created_at: TS,
    updated_at: TS,
    ...overrides,
  });
}

function addRecord(db, id = 'r1', overrides = {}) {
  return insertRow(db, 'aw_record', {
    id,
    kind: 'episodic',
    entry: 'curiosity',
    domain: 'self',
    gist: '一条候选记录',
    her_words: '这是她的原话',
    confidence: 0.3,
    importance: 0.5,
    storage_strength: 0.5,
    retrieval_strength: 1.0,
    state: 'provisional',
    valid_from: TS,
    curiosity_state: 'fresh',
    last_touched_at: TS,
    touch_count: 0,
    touch_kinds: '[]',
    policy_version: 'v1.1',
    created_at: TS,
    updated_at: TS,
    ...overrides,
  });
}

function addAppraisal(db, id = 'ap1', overrides = {}) {
  return insertRow(db, 'aw_appraisal', {
    id,
    question_id: 'q1',
    inquiry_id: null,
    record_id: null,
    at: TS,
    her_words: null,
    curious: 0,
    resolved: 0,
    scores: '{}',
    decision: 'skip',
    confidence_after: null,
    source: 'her-self-report',
    created_at: TS,
    updated_at: TS,
    ...overrides,
  });
}

function addTouch(db, id = 't1', overrides = {}) {
  return insertRow(db, 'aw_touch', {
    id,
    record_id: 'r1',
    question_id: null,
    inquiry_id: null,
    evidence_id: null,
    via: 'explore',
    success: 1,
    attestation: 'self_report',
    at: TS,
    op_key: `op-${id}`,
    source_ref: 'source-ref-1',
    created_at: TS,
    updated_at: TS,
    ...overrides,
  });
}

function addContradiction(db, id = 'c1', overrides = {}) {
  return insertRow(db, 'aw_contradiction', {
    id,
    question_id: 'q1',
    state: 'open',
    resolution: null,
    follow_up_question_id: null,
    detected_at: TS,
    record_ids: JSON.stringify(['r1']),
    evidence_ids: '[]',
    created_at: TS,
    updated_at: TS,
    ...overrides,
  });
}

function addEdge(db, id = 'edge1', overrides = {}) {
  return insertRow(db, 'aw_association_edge', {
    id,
    from_record_id: 'r1',
    to_record_id: 'r2',
    relation: 'thematic',
    why: '她说的联系理由',
    strength: 0.5,
    co_activation_count: 0,
    last_activated_at: null,
    created_at: TS,
    updated_at: TS,
    ...overrides,
  });
}

function addEncounter(db, id = 'enc1', overrides = {}) {
  return insertRow(db, 'aw_encounter', {
    id,
    source_kind: 'world_look',
    source_ref: 'world-look-1',
    occurred_at: TS,
    observed_cue: '一个新鲜的 cue',
    context_snippet: null,
    ttl_at: TTL,
    created_at: TS,
    updated_at: TS,
    ...overrides,
  });
}

function addDoNotMention(db, id = 'dnm1', overrides = {}) {
  return insertRow(db, 'aw_do_not_mention', {
    id,
    scope: 'owner:desk',
    target: JSON.stringify({ kind: 'term', ref: '不要提的词' }),
    source: 'owner',
    created_at: TS,
    expires_at: null,
    updated_at: TS,
    ...overrides,
  });
}

function addIdempotency(db, opKey = 'op-1', overrides = {}) {
  return insertRow(db, 'aw_idempotency', {
    op_key: opKey,
    method: 'open_question',
    payload_hash: 'payload-hash-1',
    result_json: JSON.stringify({ ids: ['q1'] }),
    created_at: TS,
    ...overrides,
  });
}

function addAudit(db, id = 'au1', overrides = {}) {
  return insertRow(db, 'aw_audit', {
    id,
    at: TS,
    actor: 'provider',
    action: 'test-transition',
    object_type: 'record',
    object_id: 'r1',
    before_hash: 'hash-before',
    after_hash: 'hash-after',
    policy_version: 'v1.1',
    note: 'hash/id only',
    ...overrides,
  });
}

function addTombstone(db, recordId = 'r2', overrides = {}) {
  return insertRow(db, 'aw_tombstone', {
    record_id: recordId,
    action: 'forget',
    at: LATER,
    reason_hash: 'reason-hash-1',
    ...overrides,
  });
}

function seedFull(db) {
  addEncounter(db, 'enc1');
  addInterest(db, 'i1');
  addQuestion(db, 'q1', 'i1', { origin: 'encounter', origin_ref: 'enc1' });
  addInquiry(db, 'inq1', 'q1');
  addEvidence(db, 'ev1', 'q1', 'inq1');
  addRecord(db, 'r1', { from_question_id: 'q1' });
  addRecord(db, 'r2', { state: 'forgotten' });
  insertRow(db, 'aw_record_evidence', { record_id: 'r1', evidence_id: 'ev1' });
  addAppraisal(db, 'ap1', { inquiry_id: 'inq1', record_id: 'r1' });
  addTouch(db, 't1', { question_id: 'q1', inquiry_id: 'inq1', evidence_id: 'ev1' });
  addContradiction(db, 'c1', {
    record_ids: JSON.stringify(['r1']),
    evidence_ids: JSON.stringify(['ev1']),
  });
  addEdge(db, 'edge1', { from_record_id: 'r1', to_record_id: 'r2' });
  addDoNotMention(db, 'dnm1');
  addIdempotency(db, 'op-1');
  addAudit(db, 'au1');
  addTombstone(db, 'r2');
}

test('M1-01: openDb enables WAL, foreign_keys and busy_timeout', (t) => {
  const { db } = tempDb(t, { migrate: false });
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
});

test('M1-01: migration creates exactly the 16 canonical aw_* tables plus runtime tables', (t) => {
  const { db } = tempDb(t);
  const names = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all().map((row) => row.name);
  assert.deepEqual(names.filter((name) => name.startsWith('aw_')), CANONICAL_TABLES);
  assert.equal(CANONICAL_TABLES.length, 16);
  assert.equal(names.includes('aw_inquiry_step'), false);
  assert.equal(names.includes('schema_migrations'), true);
  assert.equal(names.includes('assoc_weave_consumer_binding'), true);
  assert.equal(names.includes('record_index_dirty'), true);
  assert.equal(names.length, 19);
});

test('M1-01: first apply records versions 1..4 (M2-03 rebuild, AssocWeave rename) and seeds schema/policy versions', (t) => {
  const state = tempDb(t, { migrate: false });
  const first = applyMigrations(state.db);
  assert.deepEqual(first, { applied: [1, 2, 3, 4], schemaVersion: 4 });

  const ledger = state.db.prepare(
    'SELECT version, name, checksum, applied_at FROM schema_migrations',
  ).all();
  assert.equal(ledger.length, 4);
  assert.equal(ledger[0].version, 1);
  assert.equal(ledger[0].name, '001_initial.sql');
  assert.match(ledger[0].checksum, /^[0-9a-f]{64}$/);
  assert.match(ledger[0].applied_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(ledger[1].version, 2);
  assert.equal(ledger[1].name, '002_cleanup_forget.sql');
  assert.match(ledger[1].checksum, /^[0-9a-f]{64}$/);
  assert.equal(ledger[2].version, 3);
  assert.equal(ledger[2].name, '003_rename_to_associative_memory.sql');
  assert.match(ledger[2].checksum, /^[0-9a-f]{64}$/);
  assert.equal(ledger[3].version, 4);
  assert.equal(ledger[3].name, '004_rename_to_assoc_weave.sql');
  assert.match(ledger[3].checksum, /^[0-9a-f]{64}$/);

  const meta = Object.fromEntries(
    state.db.prepare('SELECT key, value FROM aw_meta').all().map((row) => [row.key, row.value]),
  );
  assert.equal(meta.schema_version, '1');
  assert.equal(meta.policy_version, 'v1.1');
});

test('M1-01: applyMigrations is idempotent at the same version', (t) => {
  const state = tempDb(t, { migrate: false });
  applyMigrations(state.db);
  const shape = () => state.db.prepare(
    'SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name',
  ).all().map((row) => ({ type: row.type, name: row.name, tbl: row.tbl_name, sql: row.sql }));
  const before = shape();

  const second = applyMigrations(state.db);
  assert.deepEqual(second, { applied: [], schemaVersion: 4 });
  assert.deepEqual(shape(), before);
  assert.equal(state.db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n, 4);
  assert.equal(state.db.prepare('SELECT COUNT(*) AS n FROM aw_meta').get().n, 2);
});

test('M1-01: canonical column inventory matches design v1.1 (all 16 tables)', (t) => {
  const { db } = tempDb(t);
  for (const table of CANONICAL_TABLES) {
    const columns = db.prepare(`PRAGMA table_xinfo("${table}")`).all();
    assert.deepEqual(columns.map((column) => column.name), EXPECTED_COLUMNS[table], table);
    if (table === 'aw_record') {
      const learned = columns.find((column) => column.name === 'learned_at');
      assert.equal(learned.hidden, 2, 'learned_at is a virtual generated column');
      assert.equal(learned.type, 'TEXT');
    } else {
      assert.ok(columns.every((column) => column.hidden === 0), `${table}: only plain columns`);
    }
  }
});

test('M1-01: primary keys cover all canonical tables, including the composite record-evidence PK', (t) => {
  const { db } = tempDb(t);
  const expected = Object.fromEntries(CANONICAL_TABLES.map((table) => [table, ['id']]));
  expected.aw_meta = ['key'];
  expected.aw_record_evidence = ['record_id', 'evidence_id'];
  expected.aw_idempotency = ['op_key'];
  expected.aw_tombstone = ['record_id'];

  for (const table of CANONICAL_TABLES) {
    const pk = db.prepare(`PRAGMA table_info("${table}")`).all()
      .filter((column) => column.pk > 0)
      .sort((a, b) => a.pk - b.pk);
    assert.deepEqual(pk.map((column) => column.name), expected[table], table);
    assert.ok(pk.every((column) => column.notnull === 1), `${table}: PK columns are NOT NULL`);
  }
});

test('M1-01: every foreign key uses ON DELETE RESTRICT and target/column pairs match v1.1', (t) => {
  const { db } = tempDb(t);
  const expected = [
    'aw_interest.reopened_from->aw_question',
    'aw_question.interest_id->aw_interest',
    'aw_question.origin_ref->aw_encounter',
    'aw_inquiry.question_id->aw_question',
    'aw_evidence.question_id->aw_question',
    'aw_evidence.inquiry_id->aw_inquiry',
    'aw_evidence.supersedes->aw_evidence',
    'aw_appraisal.question_id->aw_question',
    'aw_appraisal.inquiry_id->aw_inquiry',
    'aw_appraisal.record_id->aw_record',
    'aw_record.from_question_id->aw_question',
    'aw_record.supersedes->aw_record',
    'aw_record.superseded_by->aw_record',
    'aw_record_evidence.record_id->aw_record',
    'aw_record_evidence.evidence_id->aw_evidence',
    'aw_touch.record_id->aw_record',
    'aw_touch.question_id->aw_question',
    'aw_touch.inquiry_id->aw_inquiry',
    'aw_touch.evidence_id->aw_evidence',
    'aw_contradiction.question_id->aw_question',
    'aw_contradiction.follow_up_question_id->aw_question',
    'aw_association_edge.from_record_id->aw_record',
    'aw_association_edge.to_record_id->aw_record',
    'aw_tombstone.record_id->aw_record',
  ].sort();

  const actual = [];
  let count = 0;
  for (const table of CANONICAL_TABLES) {
    const keys = db.prepare(`PRAGMA foreign_key_list("${table}")`).all();
    for (const key of keys) {
      count += 1;
      assert.equal(key.on_delete, 'RESTRICT', `${table}.${key.from}`);
      actual.push(`${table}.${key.from}->${key.table}`);
    }
  }
  assert.equal(count, 24);
  assert.deepEqual(actual.sort(), expected);
});

test('M1-01: required indexes (including unique/partial) exist with expected columns', (t) => {
  const { db } = tempDb(t);
  const present = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL",
  ).all().map((row) => row.name).sort();
  assert.deepEqual(present, [...EXPECTED_INDEXES].sort());

  const columnNames = (name) => db.prepare(`PRAGMA index_info("${name}")`).all()
    .sort((a, b) => a.seqno - b.seqno)
    .map((row) => row.name);
  assert.deepEqual(columnNames('idx_aw_interest_state'), ['state']);
  assert.deepEqual(columnNames('idx_aw_question_interest_state'), ['interest_id', 'state']);
  assert.deepEqual(columnNames('idx_aw_question_state_review'), ['state', 'next_review_at']);
  assert.deepEqual(columnNames('idx_aw_inquiry_question_started'), ['question_id', 'started_at']);
  assert.deepEqual(columnNames('idx_aw_evidence_question_state'), ['question_id', 'state']);
  assert.deepEqual(columnNames('idx_aw_appraisal_question_at'), ['question_id', 'at']);
  assert.deepEqual(columnNames('idx_aw_record_entry_state_curiosity_touched'), [
    'entry', 'state', 'curiosity_state', 'last_touched_at',
  ]);
  assert.deepEqual(columnNames('idx_aw_record_anchor_kind_review'), ['anchor_kind', 'review_at']);
  assert.deepEqual(columnNames('idx_aw_record_from_question'), ['from_question_id']);
  assert.deepEqual(columnNames('idx_aw_record_state_expires'), ['state', 'expires_at']);
  assert.deepEqual(columnNames('idx_aw_record_evidence_evidence'), ['evidence_id']);
  assert.deepEqual(columnNames('idx_aw_touch_record_at'), ['record_id', 'at']);
  assert.deepEqual(columnNames('idx_aw_touch_record_success_at'), ['record_id', 'success', 'at']);
  assert.deepEqual(columnNames('idx_aw_contradiction_state_detected'), ['state', 'detected_at']);
  assert.deepEqual(columnNames('idx_aw_association_edge_from'), ['from_record_id']);
  assert.deepEqual(columnNames('idx_aw_association_edge_to'), ['to_record_id']);
  assert.deepEqual(columnNames('idx_aw_encounter_state_ttl'), ['state', 'ttl_at']);
  assert.deepEqual(columnNames('idx_aw_do_not_mention_scope_state_expires'), [
    'scope', 'state', 'expires_at',
  ]);
  assert.deepEqual(columnNames('idx_aw_idempotency_method_created'), ['method', 'created_at']);
  assert.deepEqual(columnNames('idx_aw_audit_at'), ['at']);
  assert.deepEqual(columnNames('idx_aw_audit_object'), ['object_type', 'object_id']);

  const partial = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'uq_aw_question_live_per_interest'",
  ).get().sql;
  assert.match(partial, /CREATE UNIQUE INDEX/i);
  assert.match(partial, /WHERE\s+state IN \('open', 'in_check'\)/i);
  const flags = db.prepare("PRAGMA index_list('aw_question')").all()
    .find((row) => row.name === 'uq_aw_question_live_per_interest');
  assert.equal(flags.unique, 1);
  assert.equal(flags.partial, 1);

  for (const name of ['uq_aw_touch_op_key', 'uq_aw_association_edge_triple']) {
    const index = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name);
    assert.match(index.sql, /CREATE UNIQUE INDEX/i, name);
  }
});

test('M1-01: at most one open or in_check question per interest (partial unique index works)', (t) => {
  const { db } = tempDb(t);
  addInterest(db, 'i1');
  addQuestion(db, 'q-open', 'i1', { state: 'open' });

  const insertQuestion = (id, state) => addQuestion(db, id, 'i1', { state });
  assert.throws(() => insertQuestion('q-open-2', 'open'), /UNIQUE constraint failed/);
  assert.throws(() => insertQuestion('q-check', 'in_check'), /UNIQUE constraint failed/);

  db.prepare('UPDATE aw_question SET state = ?, updated_at = ? WHERE id = ?')
    .run('parked', LATER, 'q-open');
  insertQuestion('q-open-2', 'open');
  assert.throws(() => insertQuestion('q-check', 'in_check'), /UNIQUE constraint failed/);

  db.prepare('UPDATE aw_question SET state = ?, updated_at = ? WHERE id = ?')
    .run('answered', LATER, 'q-open-2');
  insertQuestion('q-check', 'in_check');
  insertQuestion('q-parked-1', 'parked');
  insertQuestion('q-parked-2', 'parked');

  const states = Object.fromEntries(
    db.prepare('SELECT id, state FROM aw_question').all().map((row) => [row.id, row.state]),
  );
  assert.deepEqual(states, {
    'q-check': 'in_check',
    'q-open-2': 'answered',
    'q-open': 'parked',
    'q-parked-1': 'parked',
    'q-parked-2': 'parked',
  });
});

test('M1-01: aw_touch.op_key and the association edge triple are unique', (t) => {
  const { db } = tempDb(t);
  addRecord(db, 'r1');
  addRecord(db, 'r2');
  addTouch(db, 't1', { op_key: 'shared-op' });

  assert.throws(
    () => addTouch(db, 't2', { op_key: 'shared-op' }),
    /UNIQUE constraint failed: aw_touch.op_key/,
  );
  addTouch(db, 't3', { op_key: 'another-op' });

  addEdge(db, 'e1', { relation: 'thematic', why: 'first why' });
  assert.throws(
    () => addEdge(db, 'e2', { relation: 'thematic', why: 'same triple' }),
    /UNIQUE constraint failed: aw_association_edge.from_record_id, aw_association_edge.to_record_id, aw_association_edge.relation/,
  );
  addEdge(db, 'e3', { relation: 'causal', why: 'different relation' });
  addEdge(db, 'e4', {
    from_record_id: 'r2', to_record_id: 'r1', relation: 'thematic', why: 'reversed direction',
  });
});

test('M1-01: aw_record CHECK enforces curiosity her_words and the anchor field set; a valid anchor needs no curiosity', (t) => {
  const { db } = tempDb(t);
  assert.throws(() => addRecord(db, 'bad-words', { her_words: null }), /CHECK constraint failed/);
  assert.throws(() => addRecord(db, 'bad-words-blank', { her_words: '   ' }), /CHECK constraint failed/);
  assert.throws(() => addRecord(db, 'bad-entry', { entry: 'anchor' }), /CHECK constraint failed/);
  assert.throws(
    () => addRecord(db, 'bad-anchor-kind', {
      entry: 'anchor', her_words: null, anchor_kind: 'rule', anchor_source_ref: 'owner-msg-1',
      owner_confirmed: 1, review_at: LATER,
    }),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => addRecord(db, 'bad-anchor-source', {
      entry: 'anchor', her_words: null, anchor_kind: 'preference', anchor_source_ref: ' ',
      owner_confirmed: 1, review_at: LATER,
    }),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => addRecord(db, 'bad-anchor-review', {
      entry: 'anchor', her_words: null, anchor_kind: 'preference', anchor_source_ref: 'owner-msg-1',
      owner_confirmed: 1,
    }),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => addRecord(db, 'bad-anchor-confirm', {
      entry: 'anchor', her_words: null, anchor_kind: 'preference', anchor_source_ref: 'owner-msg-1',
      review_at: LATER,
    }),
    /CHECK constraint failed/,
  );
  assert.throws(() => addRecord(db, 'bad-kind', { kind: 'curiosity' }), /CHECK constraint failed/);
  assert.throws(() => addRecord(db, 'bad-state', { state: 'belief' }), /CHECK constraint failed/);
  assert.throws(() => addRecord(db, 'bad-sensitivity', { sensitivity: 'secret' }), /CHECK constraint failed/);

  addRecord(db, 'anchor-valid', {
    kind: 'semantic', entry: 'anchor', domain: 'self', her_words: null,
    anchor_kind: 'preference', anchor_source_ref: 'owner-msg-1', owner_confirmed: 1,
    review_at: LATER, confidence: 0.9,
  });
  const anchor = db.prepare('SELECT * FROM aw_record WHERE id = ?').get('anchor-valid');
  assert.equal(anchor.entry, 'anchor');
  assert.equal(anchor.her_words, null);
  assert.equal(anchor.owner_confirmed, 1);
  assert.equal(anchor.review_at, LATER);
  assert.equal(anchor.pinned, 0);
  assert.equal(anchor.paused, 0);
  assert.equal(anchor.curiosity_state, 'fresh');
  assert.equal(anchor.touch_count, 0);
});

test('M1-01: evidence CHECK enforces web url and snapshot_verified proof; appraisal archives curious=true with empty her_words', (t) => {
  const { db } = tempDb(t);
  addInterest(db, 'i1');
  addQuestion(db, 'q1');
  addInquiry(db, 'inq1');

  assert.throws(() => addEvidence(db, 'ev-no-url', 'q1', 'inq1', { url: null }), /CHECK constraint failed/);
  assert.throws(() => addEvidence(db, 'ev-blank-url', 'q1', 'inq1', { url: '  ' }), /CHECK constraint failed/);
  assert.throws(() => addEvidence(db, 'ev-blank-quote', 'q1', 'inq1', { quote: '  ' }), /CHECK constraint failed/);
  assert.throws(() => addEvidence(db, 'ev-bad-kind', 'q1', 'inq1', { kind: 'rumor' }), /CHECK constraint failed/);
  assert.throws(
    () => addEvidence(db, 'ev-unproven-snapshot', 'q1', 'inq1', { verification: 'snapshot_verified' }),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => addEvidence(db, 'ev-half-snapshot', 'q1', 'inq1', {
      verification: 'snapshot_verified', snapshot_hash: 'abc',
    }),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => addEvidence(db, 'ev-bad-credibility', 'q1', 'inq1', { credibility: 1.1 }),
    /CHECK constraint failed/,
  );

  addEvidence(db, 'ev-snapshot', 'q1', 'inq1', {
    verification: 'snapshot_verified', snapshot_hash: 'abc123', snapshot_ref: 'snapshot://one',
  });
  addEvidence(db, 'ev-attested', 'q1', 'inq1', { kind: 'said', url: null });
  const snapshot = db.prepare('SELECT * FROM aw_evidence WHERE id = ?').get('ev-snapshot');
  assert.equal(snapshot.verification, 'snapshot_verified');
  assert.equal(snapshot.snapshot_hash, 'abc123');
  assert.equal(snapshot.state, 'active');
  assert.equal(snapshot.credibility, 0.5);

  // Appraisal must be retained even when curious=1 but herWords is empty:
  // the write gate, not a schema CHECK, decides whether a long-term record follows.
  addAppraisal(db, 'ap-curious-empty', { curious: 1, her_words: null, decision: 'skip' });
  const appraisal = db.prepare('SELECT * FROM aw_appraisal WHERE id = ?').get('ap-curious-empty');
  assert.equal(appraisal.curious, 1);
  assert.equal(appraisal.her_words, null);
  assert.equal(appraisal.source, 'her-self-report');
  assert.equal(appraisal.resolved, 0);
  assert.equal(appraisal.scores, '{}');

  assert.throws(
    () => addAppraisal(db, 'ap-bad-curious', { curious: 2 }),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => addAppraisal(db, 'ap-bad-decision', { decision: 'maybe' }),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => addAppraisal(db, 'ap-bad-source', { source: 'provider' }),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => addAppraisal(db, 'ap-bad-confidence', { confidence_after: -0.1 }),
    /CHECK constraint failed/,
  );
});

test('M1-01: touch, encounter, do_not_mention and contradiction CHECK constraints', (t) => {
  const { db } = tempDb(t);
  addInterest(db, 'i1');
  addQuestion(db, 'q1');
  addRecord(db, 'r1');

  assert.throws(
    () => addTouch(db, 't-bad-success', { success: 1, source_ref: null }),
    /CHECK constraint failed/,
  );
  assert.throws(() => addTouch(db, 't-bad-via', { via: 'reencounter' }), /CHECK constraint failed/);
  assert.throws(() => addTouch(db, 't-bad-attestation', { attestation: 'guess' }), /CHECK constraint failed/);
  assert.throws(() => addTouch(db, 't-bad-bool', { success: 2 }), /CHECK constraint failed/);
  addTouch(db, 't-failed', { success: 0, source_ref: null });
  addTouch(db, 't-explore', { via: 'explore', success: 1, source_ref: 'answer-1' });
  addTouch(db, 't-self-recall', { via: 'self_recall', success: 1, source_ref: 'turn-1' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM aw_touch').get().n, 3);

  addEncounter(db, 'enc-valid');
  const encounter = db.prepare('SELECT * FROM aw_encounter WHERE id = ?').get('enc-valid');
  assert.equal(encounter.state, 'noticed');
  assert.equal(encounter.entity_keys, '[]');
  assert.deepEqual(JSON.parse(encounter.novelty_signal), {
    unfamiliarity: 0, surprise: 0, partialFamiliarity: 0, learnability: 0, cost: 0,
  });
  assert.throws(
    () => addEncounter(db, 'enc-bad-kind', { source_kind: 'dream' }),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => addEncounter(db, 'enc-bad-state', { state: 'done' }),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => addEncounter(db, 'enc-blank-source', { source_ref: '  ' }),
    /CHECK constraint failed/,
  );

  addDoNotMention(db, 'dnm-valid');
  assert.equal(db.prepare('SELECT state FROM aw_do_not_mention WHERE id = ?').get('dnm-valid').state, 'active');
  assert.throws(
    () => addDoNotMention(db, 'dnm-bad-source', { source: 'system' }),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => addDoNotMention(db, 'dnm-bad-target', { target: JSON.stringify({ kind: 'other', ref: 'x' }) }),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => addDoNotMention(db, 'dnm-missing-kind', { target: JSON.stringify({ ref: 'x' }) }),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => addDoNotMention(db, 'dnm-bad-revoked', { state: 'revoked' }),
    /CHECK constraint failed/,
  );
  db.prepare('UPDATE aw_do_not_mention SET state = ?, revoked_at = ?, updated_at = ? WHERE id = ?')
    .run('revoked', LATER, LATER, 'dnm-valid');
  assert.throws(
    () => db.prepare('UPDATE aw_do_not_mention SET state = ? WHERE id = ?').run('active', 'dnm-valid'),
    /CHECK constraint failed/,
  );
  addDoNotMention(db, 'dnm-revoked-ok', { state: 'revoked', revoked_at: LATER });

  addContradiction(db, 'c-valid');
  assert.deepEqual(JSON.parse(db.prepare(
    'SELECT record_ids, evidence_ids FROM aw_contradiction WHERE id = ?',
  ).get('c-valid').record_ids), ['r1']);
  assert.throws(
    () => addContradiction(db, 'c-empty', { record_ids: '[]' }),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => addContradiction(db, 'c-malformed', { record_ids: 'not-json' }),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => addContradiction(db, 'c-bad-state', { state: 'closed' }),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => addContradiction(db, 'c-bad-resolution', { state: 'resolved', resolution: 'needs_more' }),
    /CHECK constraint failed/,
  );
  addContradiction(db, 'c-needs-more', { state: 'open', resolution: 'needs_more' });
});

test('M1-01: JSON columns reject malformed/wrong-shaped values and complex links stay in JSON', (t) => {
  const { db } = tempDb(t);
  seedFull(db);

  const cases = [
    ['aw_interest', 'from_event_ids', 'i1', 'not-json'],
    ['aw_interest', 'from_event_ids', 'i1', '{}'],
    ['aw_question', 'gap', 'q1', '{"missing":""}'],
    ['aw_question', 'cost', 'q1', '[]'],
    ['aw_inquiry', 'budget', 'inq1', '[]'],
    ['aw_inquiry', 'used', 'inq1', 'not-json'],
    ['aw_inquiry', 'steps', 'inq1', '{}'],
    ['aw_appraisal', 'scores', 'ap1', '[]'],
    ['aw_appraisal', 'candidate', 'ap1', 'not-json'],
    ['aw_record', 'touch_kinds', 'r1', '{}'],
    ['aw_contradiction', 'record_ids', 'c1', '[]'],
    ['aw_contradiction', 'evidence_ids', 'c1', '{}'],
    ['aw_encounter', 'entity_keys', 'enc1', '{}'],
    ['aw_encounter', 'novelty_signal', 'enc1', '[]'],
    ['aw_do_not_mention', 'target', 'dnm1', '{"kind":"other","ref":"x"}'],
    ['aw_idempotency', 'result_json', 'op-1', 'not-json'],
  ];
  for (const [table, column, idValue, bad] of cases) {
    const keyColumn = table === 'aw_idempotency' ? 'op_key' : 'id';
    assert.throws(
      () => db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${keyColumn} = ?`).run(bad, idValue),
      /CHECK constraint failed/,
      `${table}.${column} must reject ${bad}`,
    );
  }

  const contradiction = db.prepare('SELECT record_ids, evidence_ids FROM aw_contradiction WHERE id = ?').get('c1');
  assert.deepEqual(JSON.parse(contradiction.record_ids), ['r1']);
  assert.deepEqual(JSON.parse(contradiction.evidence_ids), ['ev1']);
  const steps = JSON.parse(db.prepare('SELECT steps FROM aw_inquiry WHERE id = ?').get('inq1').steps);
  assert.deepEqual(steps, []);
});

test('M1-01: a full canonical fixture passes foreign_key_check/integrity_check; referenced deletes are RESTRICTed', (t) => {
  const { db } = tempDb(t);
  seedFull(db);

  for (const table of CANONICAL_TABLES) {
    const count = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    assert.ok(count > 0, `${table} should be populated by the fixture`);
  }
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(
    db.prepare('PRAGMA integrity_check').all().map((row) => row.integrity_check),
    ['ok'],
  );

  const record = db.prepare('SELECT * FROM aw_record WHERE id = ?').get('r1');
  assert.equal(record.kind, 'episodic');
  assert.equal(record.entry, 'curiosity');
  assert.equal(record.domain, 'self');
  assert.equal(record.state, 'provisional');
  assert.equal(record.confidence, 0.3);
  assert.equal(record.importance, 0.5);
  assert.equal(record.storage_strength, 0.5);
  assert.equal(record.retrieval_strength, 1);
  assert.equal(record.curiosity_state, 'fresh');
  assert.equal(record.touch_count, 0);
  assert.equal(record.owner_confirmed, 0);
  assert.equal(record.learned_at, TS);
  assert.equal(record.learned_at, record.created_at);

  const inquiry = db.prepare('SELECT * FROM aw_inquiry WHERE id = ?').get('inq1');
  assert.equal(inquiry.state, 'created');
  assert.deepEqual(JSON.parse(inquiry.budget), { search: 2, fetch: 3 });
  assert.deepEqual(JSON.parse(inquiry.used), { search: 0, fetch: 0 });
  assert.deepEqual(JSON.parse(inquiry.steps), []);

  assert.throws(
    () => db.prepare('DELETE FROM aw_record WHERE id = ?').run('r1'),
    /FOREIGN KEY constraint failed/,
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM aw_record WHERE id = ?').get('r1').n, 1);
  assert.throws(
    () => db.prepare('DELETE FROM aw_evidence WHERE id = ?').run('ev1'),
    /FOREIGN KEY constraint failed/,
  );
  assert.throws(
    () => addTouch(db, 't-missing-parent', { record_id: 'does-not-exist', op_key: 'op-missing' }),
    /FOREIGN KEY constraint failed/,
  );
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('M1-01: close then reopen keeps WAL, rows and ledger; re-apply is a no-op', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'assoc-weave-m1-01-'));
  const file = path.join(dir, 'memory.sqlite');
  let db = openDb(file);
  try {
    applyMigrations(db);
    addInterest(db, 'i1');
    addRecord(db, 'r1');
    closeDb(db);
    closeDb(db);
    assert.equal(db.isOpen, false);

    db = openDb(file);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM aw_record').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n, 4);
    assert.deepEqual(applyMigrations(db), { applied: [], schemaVersion: 4 });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM aw_record').get().n, 1);
    assert.deepEqual(
      db.prepare('PRAGMA integrity_check').all().map((row) => row.integrity_check),
      ['ok'],
    );
  } finally {
    closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M1-01: a failing migration rolls back atomically, stays retryable, and later versions upgrade cleanly', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'assoc-weave-m1-01-'));
  const migrationsDir = path.join(dir, 'migrations');
  mkdirSync(migrationsDir);
  const firstFile = path.join(migrationsDir, '001_probe.sql');
  const secondFile = path.join(migrationsDir, '002_probe.sql');
  const db = openDb(path.join(dir, 'memory.sqlite'));
  try {
    writeFileSync(firstFile, [
      'CREATE TABLE m1_probe_one (id TEXT PRIMARY KEY);',
      'CREATE TABLE m1_probe_two (id TEXT PRIMARY KEY);',
      "INSERT INTO m1_probe_missing (id) VALUES ('boom');",
      '',
    ].join('\n'), 'utf8');
    const migrate = () => applyMigrations(db, { migrationsDir });
    assert.throws(() => migrate(), /no such table: m1_probe_missing/);
    const afterFailure = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'm1_probe_%'",
    ).all().map((row) => row.name);
    assert.deepEqual(afterFailure, []);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n, 0);

    writeFileSync(firstFile, [
      'CREATE TABLE m1_probe_one (id TEXT PRIMARY KEY);',
      'CREATE TABLE m1_probe_two (id TEXT PRIMARY KEY);',
      '',
    ].join('\n'), 'utf8');
    assert.deepEqual(migrate(), { applied: [1], schemaVersion: 1 });
    db.prepare('INSERT INTO m1_probe_one (id) VALUES (?)').run('keep-me');

    writeFileSync(secondFile, 'CREATE TABLE m1_probe_three (id TEXT PRIMARY KEY);\n', 'utf8');
    assert.deepEqual(migrate(), { applied: [2], schemaVersion: 2 });
    assert.equal(db.prepare('SELECT id FROM m1_probe_one').get().id, 'keep-me');
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'm1_probe_three'").get().n,
      1,
    );
    assert.deepEqual(migrate(), { applied: [], schemaVersion: 2 });

    writeFileSync(firstFile, `${readFileSync(firstFile, 'utf8')}\n-- edited after being applied\n`, 'utf8');
    assert.throws(() => migrate(), /different checksum/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n, 2);
  } finally {
    closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});
