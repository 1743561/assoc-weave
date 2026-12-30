-- fish-memory M1-01 initial canonical schema.
-- Basis: design v1.1 section 7.1 and architecture v1.1 section 3.1.
-- 16 canonical fm_* tables. The migration ledger (schema_migrations) is
-- infrastructure and is created by src/storage/sqlite.mjs, not here.
--
-- v1.1 decisions reflected here:
--   * anchor is NOT a separate table: it is fm_record with entry='anchor' and
--     anchor_kind / anchor_source_ref / owner_confirmed / review_at.
--   * Encounter and DoNotMention are first-class tables (fm_encounter,
--     fm_do_not_mention).
--   * fm_inquiry.steps JSON replaces fm_inquiry_step.
--   * fm_contradiction.record_ids / evidence_ids are JSON arrays, no join tables.
--   * MemoryRecord.evidenceIds is the fm_record_evidence join table, not a
--     duplicated JSON column.
--   * opKey is kept in the idempotency layer (fm_idempotency.op_key PK) and in
--     fm_touch.op_key UNIQUE; it is not copied onto every object table.
--   * Every foreign key is ON DELETE RESTRICT (no cascade deletes; audit and
--     evidence must not disappear with a record).
--   * learned_at is a generated alias of created_at: architecture v1.1 says
--     "take createdAt at write time"; there is no event-time backfill.

CREATE TABLE fm_meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);

CREATE TABLE fm_interest (
  id TEXT PRIMARY KEY NOT NULL,
  her_words TEXT NOT NULL CHECK (length(trim(her_words)) > 0),
  why_interesting TEXT NOT NULL CHECK (length(trim(why_interesting)) > 0),
  from_event_ids TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(from_event_ids) AND json_type(from_event_ids) = 'array'),
  state TEXT NOT NULL DEFAULT 'spark'
    CHECK (state IN ('spark', 'open', 'probing', 'answered', 'abandoned')),
  seen_at TEXT NOT NULL,
  reopened_from TEXT REFERENCES fm_question(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_fm_interest_state ON fm_interest (state);

CREATE TABLE fm_question (
  id TEXT PRIMARY KEY NOT NULL,
  interest_id TEXT NOT NULL REFERENCES fm_interest(id) ON DELETE RESTRICT,
  text TEXT NOT NULL CHECK (length(trim(text)) > 0),
  her_words TEXT NOT NULL CHECK (length(trim(her_words)) > 0),
  gap TEXT NOT NULL
    CHECK (
      json_valid(gap)
      AND json_type(gap) = 'object'
      AND length(trim(COALESCE(json_extract(gap, '$.missing'), ''))) > 0
    ),
  expected_info_gain REAL
    CHECK (expected_info_gain IS NULL OR (expected_info_gain >= 0 AND expected_info_gain <= 1)),
  learnability REAL
    CHECK (learnability IS NULL OR (learnability >= 0 AND learnability <= 1)),
  cost TEXT
    CHECK (cost IS NULL OR (json_valid(cost) AND json_type(cost) = 'object')),
  why_now TEXT NOT NULL CHECK (length(trim(why_now)) > 0),
  origin TEXT NOT NULL DEFAULT 'conversation'
    CHECK (origin IN ('conversation', 'interest-gate', 'encounter')),
  origin_ref TEXT REFERENCES fm_encounter(id) ON DELETE RESTRICT,
  state TEXT NOT NULL DEFAULT 'open'
    CHECK (state IN ('open', 'in_check', 'parked', 'answered', 'retired')),
  ask_count INTEGER NOT NULL DEFAULT 0 CHECK (ask_count >= 0),
  last_shown_turn_id TEXT,
  next_review_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (origin <> 'encounter' OR origin_ref IS NOT NULL)
);

-- At most one open/in_check question per interest (parked/answered/retired are excluded).
CREATE UNIQUE INDEX uq_fm_question_live_per_interest
  ON fm_question (interest_id)
  WHERE state IN ('open', 'in_check');
CREATE INDEX idx_fm_question_interest_state
  ON fm_question (interest_id, state);
CREATE INDEX idx_fm_question_state_review
  ON fm_question (state, next_review_at);

CREATE TABLE fm_inquiry (
  id TEXT PRIMARY KEY NOT NULL,
  question_id TEXT NOT NULL REFERENCES fm_question(id) ON DELETE RESTRICT,
  "trigger" TEXT NOT NULL CHECK ("trigger" IN ('interest-gate', 'manual', 'revisit')),
  state TEXT NOT NULL DEFAULT 'created'
    CHECK (state IN ('created', 'recalling', 'looking', 'ready', 'done', 'failed')),
  budget TEXT NOT NULL DEFAULT '{"search":2,"fetch":3}'
    CHECK (json_valid(budget) AND json_type(budget) = 'object'),
  used TEXT NOT NULL DEFAULT '{"search":0,"fetch":0}'
    CHECK (json_valid(used) AND json_type(used) = 'object'),
  steps TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(steps) AND json_type(steps) = 'array'),
  policy_version TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  stop_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_fm_inquiry_question_started
  ON fm_inquiry (question_id, started_at);

CREATE TABLE fm_evidence (
  id TEXT PRIMARY KEY NOT NULL,
  question_id TEXT NOT NULL REFERENCES fm_question(id) ON DELETE RESTRICT,
  inquiry_id TEXT NOT NULL REFERENCES fm_inquiry(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('memory', 'said', 'web', 'tool')),
  url TEXT,
  title TEXT,
  quote TEXT NOT NULL CHECK (length(trim(quote)) > 0),
  accessed_at TEXT NOT NULL,
  verification TEXT NOT NULL DEFAULT 'attested_by_her'
    CHECK (verification IN ('snapshot_verified', 'attested_by_her')),
  snapshot_hash TEXT,
  snapshot_ref TEXT,
  source_ref TEXT,
  credibility REAL NOT NULL DEFAULT 0.5 CHECK (credibility >= 0 AND credibility <= 1),
  stale_at TEXT,
  supersedes TEXT REFERENCES fm_evidence(id) ON DELETE RESTRICT,
  state TEXT NOT NULL DEFAULT 'active'
    CHECK (state IN ('active', 'stale', 'retracted')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (kind <> 'web' OR (url IS NOT NULL AND length(trim(url)) > 0)),
  CHECK (
    verification <> 'snapshot_verified'
    OR (
      snapshot_hash IS NOT NULL AND length(trim(snapshot_hash)) > 0
      AND snapshot_ref IS NOT NULL AND length(trim(snapshot_ref)) > 0
    )
  )
);

CREATE INDEX idx_fm_evidence_question_state
  ON fm_evidence (question_id, state);

CREATE TABLE fm_appraisal (
  id TEXT PRIMARY KEY NOT NULL,
  question_id TEXT NOT NULL REFERENCES fm_question(id) ON DELETE RESTRICT,
  inquiry_id TEXT REFERENCES fm_inquiry(id) ON DELETE RESTRICT,
  record_id TEXT REFERENCES fm_record(id) ON DELETE RESTRICT,
  at TEXT NOT NULL,
  her_words TEXT,
  curious INTEGER NOT NULL CHECK (curious IN (0, 1)),
  resolved INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0, 1)),
  scores TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(scores) AND json_type(scores) = 'object'),
  decision TEXT NOT NULL CHECK (decision IN ('commit', 'skip', 'retry', 'park')),
  candidate TEXT
    CHECK (candidate IS NULL OR (json_valid(candidate) AND json_type(candidate) = 'object')),
  confidence_after REAL
    CHECK (confidence_after IS NULL OR (confidence_after >= 0 AND confidence_after <= 1)),
  source TEXT NOT NULL DEFAULT 'her-self-report' CHECK (source = 'her-self-report'),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
  -- Deliberately no CHECK tying curious=1 to a non-empty her_words: the
  -- Appraisal row must be retained even when the curiosity gate rejects the
  -- request (architecture v1.1: appraisal is written regardless of curious
  -- and herWords). The Write Gate, not the schema, enforces that rule.
);

CREATE INDEX idx_fm_appraisal_question_at
  ON fm_appraisal (question_id, at);

CREATE TABLE fm_record (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL DEFAULT 'episodic'
    CHECK (kind IN ('episodic', 'semantic', 'procedural', 'prospective')),
  entry TEXT NOT NULL DEFAULT 'curiosity' CHECK (entry IN ('curiosity', 'anchor')),
  domain TEXT NOT NULL DEFAULT 'world'
    CHECK (domain IN ('shared', 'task', 'self', 'world')),
  gist TEXT NOT NULL CHECK (length(trim(gist)) > 0),
  her_words TEXT,
  anchor_kind TEXT
    CHECK (
      anchor_kind IS NULL
      OR anchor_kind IN ('owner_directive', 'owner_confirm', 'commitment', 'safety', 'key_date', 'preference')
    ),
  anchor_source_ref TEXT,
  owner_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (owner_confirmed IN (0, 1)),
  review_at TEXT,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  sensitivity TEXT NOT NULL DEFAULT 'none'
    CHECK (sensitivity IN ('none', 'health', 'emotion', 'family', 'third_party')),
  from_question_id TEXT REFERENCES fm_question(id) ON DELETE RESTRICT,
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  importance REAL NOT NULL DEFAULT 0.5 CHECK (importance >= 0 AND importance <= 1),
  storage_strength REAL NOT NULL DEFAULT 0.5
    CHECK (storage_strength >= 0 AND storage_strength <= 1),
  retrieval_strength REAL NOT NULL DEFAULT 1.0
    CHECK (retrieval_strength >= 0 AND retrieval_strength <= 1),
  state TEXT NOT NULL DEFAULT 'provisional'
    CHECK (state IN ('provisional', 'active', 'disputed', 'superseded', 'retracted', 'forgotten', 'expired')),
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  expires_at TEXT,
  supersedes TEXT REFERENCES fm_record(id) ON DELETE RESTRICT,
  superseded_by TEXT REFERENCES fm_record(id) ON DELETE RESTRICT,
  scope TEXT NOT NULL DEFAULT 'owner:desk' CHECK (length(trim(scope)) > 0),
  proposition_id TEXT,
  curiosity_state TEXT NOT NULL DEFAULT 'fresh'
    CHECK (curiosity_state IN ('fresh', 'cooling', 'dormant')),
  last_touched_at TEXT NOT NULL,
  touch_count INTEGER NOT NULL DEFAULT 0 CHECK (touch_count >= 0),
  touch_kinds TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(touch_kinds) AND json_type(touch_kinds) = 'array'),
  downgraded_at TEXT,
  policy_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  learned_at TEXT GENERATED ALWAYS AS (created_at) VIRTUAL,
  updated_at TEXT NOT NULL,
  CHECK (entry <> 'curiosity' OR (her_words IS NOT NULL AND length(trim(her_words)) > 0)),
  CHECK (
    entry <> 'anchor'
    OR (
      anchor_kind IS NOT NULL
      AND anchor_source_ref IS NOT NULL AND length(trim(anchor_source_ref)) > 0
      AND owner_confirmed = 1
      AND review_at IS NOT NULL
    )
  ),
  CHECK (supersedes IS NULL OR supersedes <> id),
  CHECK (superseded_by IS NULL OR superseded_by <> id)
);

CREATE INDEX idx_fm_record_entry_state_curiosity_touched
  ON fm_record (entry, state, curiosity_state, last_touched_at);
CREATE INDEX idx_fm_record_anchor_kind_review
  ON fm_record (anchor_kind, review_at);
CREATE INDEX idx_fm_record_from_question
  ON fm_record (from_question_id);
CREATE INDEX idx_fm_record_state_expires
  ON fm_record (state, expires_at);

CREATE TABLE fm_record_evidence (
  record_id TEXT NOT NULL REFERENCES fm_record(id) ON DELETE RESTRICT,
  evidence_id TEXT NOT NULL REFERENCES fm_evidence(id) ON DELETE RESTRICT,
  PRIMARY KEY (record_id, evidence_id)
);

CREATE INDEX idx_fm_record_evidence_evidence
  ON fm_record_evidence (evidence_id);

CREATE TABLE fm_touch (
  id TEXT PRIMARY KEY NOT NULL,
  record_id TEXT NOT NULL REFERENCES fm_record(id) ON DELETE RESTRICT,
  question_id TEXT REFERENCES fm_question(id) ON DELETE RESTRICT,
  inquiry_id TEXT REFERENCES fm_inquiry(id) ON DELETE RESTRICT,
  evidence_id TEXT REFERENCES fm_evidence(id) ON DELETE RESTRICT,
  via TEXT NOT NULL CHECK (via IN ('explore', 'self_recall')),
  success INTEGER NOT NULL CHECK (success IN (0, 1)),
  attestation TEXT NOT NULL DEFAULT 'self_report'
    CHECK (attestation IN ('self_report', 'instrumented')),
  at TEXT NOT NULL,
  op_key TEXT NOT NULL CHECK (length(trim(op_key)) > 0),
  source_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (success = 0 OR (source_ref IS NOT NULL AND length(trim(source_ref)) > 0))
);

CREATE UNIQUE INDEX uq_fm_touch_op_key ON fm_touch (op_key);
CREATE INDEX idx_fm_touch_record_at ON fm_touch (record_id, at DESC);
CREATE INDEX idx_fm_touch_record_success_at ON fm_touch (record_id, success, at);

CREATE TABLE fm_contradiction (
  id TEXT PRIMARY KEY NOT NULL,
  question_id TEXT REFERENCES fm_question(id) ON DELETE RESTRICT,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'resolved', 'dismissed')),
  resolution TEXT
    CHECK (resolution IS NULL OR resolution IN ('superseded', 'provisional', 'retracted', 'needs_more')),
  follow_up_question_id TEXT REFERENCES fm_question(id) ON DELETE RESTRICT,
  detected_at TEXT NOT NULL,
  record_ids TEXT NOT NULL
    CHECK (
      json_valid(record_ids)
      AND json_type(record_ids) = 'array'
      AND json_array_length(record_ids) > 0
    ),
  evidence_ids TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(evidence_ids) AND json_type(evidence_ids) = 'array'),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (resolution IS NULL OR resolution <> 'needs_more' OR state = 'open')
);

CREATE INDEX idx_fm_contradiction_state_detected
  ON fm_contradiction (state, detected_at);

CREATE TABLE fm_association_edge (
  id TEXT PRIMARY KEY NOT NULL,
  from_record_id TEXT NOT NULL REFERENCES fm_record(id) ON DELETE RESTRICT,
  to_record_id TEXT NOT NULL REFERENCES fm_record(id) ON DELETE RESTRICT,
  relation TEXT NOT NULL
    CHECK (relation IN ('thematic', 'entity', 'temporal', 'causal', 'contrast', 'affective')),
  why TEXT NOT NULL CHECK (length(trim(why)) > 0),
  strength REAL NOT NULL DEFAULT 0.5 CHECK (strength >= 0 AND strength <= 1),
  co_activation_count INTEGER NOT NULL DEFAULT 0 CHECK (co_activation_count >= 0),
  last_activated_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX uq_fm_association_edge_triple
  ON fm_association_edge (from_record_id, to_record_id, relation);
CREATE INDEX idx_fm_association_edge_from
  ON fm_association_edge (from_record_id);
CREATE INDEX idx_fm_association_edge_to
  ON fm_association_edge (to_record_id);

CREATE TABLE fm_encounter (
  id TEXT PRIMARY KEY NOT NULL,
  source_kind TEXT NOT NULL
    CHECK (source_kind IN ('world_look', 'ambient_event', 'conversation_mention', 'tool_output', 'read_snippet')),
  source_ref TEXT NOT NULL CHECK (length(trim(source_ref)) > 0),
  occurred_at TEXT NOT NULL,
  observed_cue TEXT NOT NULL CHECK (length(trim(observed_cue)) > 0),
  context_snippet TEXT,
  entity_keys TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(entity_keys) AND json_type(entity_keys) = 'array'),
  novelty_signal TEXT NOT NULL DEFAULT '{"unfamiliarity":0,"surprise":0,"partialFamiliarity":0,"learnability":0,"cost":0}'
    CHECK (novelty_signal IS NULL OR (json_valid(novelty_signal) AND json_type(novelty_signal) = 'object')),
  state TEXT NOT NULL DEFAULT 'noticed'
    CHECK (state IN ('noticed', 'sparked', 'ignored', 'expired')),
  ttl_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_fm_encounter_state_ttl
  ON fm_encounter (state, ttl_at);

CREATE TABLE fm_do_not_mention (
  id TEXT PRIMARY KEY NOT NULL,
  scope TEXT NOT NULL CHECK (length(trim(scope)) > 0),
  target TEXT NOT NULL
    CHECK (
      json_valid(target)
      AND json_type(target) = 'object'
      AND COALESCE(json_extract(target, '$.kind'), '') IN ('record', 'term')
      AND length(trim(COALESCE(json_extract(target, '$.ref'), ''))) > 0
    ),
  source TEXT NOT NULL CHECK (source IN ('owner', 'her', 'safety')),
  created_at TEXT NOT NULL,
  expires_at TEXT,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'revoked')),
  revoked_at TEXT,
  updated_at TEXT NOT NULL,
  CHECK (
    (state = 'active' AND revoked_at IS NULL)
    OR (state = 'revoked' AND revoked_at IS NOT NULL)
  )
);

CREATE INDEX idx_fm_do_not_mention_scope_state_expires
  ON fm_do_not_mention (scope, state, expires_at);

CREATE TABLE fm_idempotency (
  op_key TEXT PRIMARY KEY NOT NULL CHECK (length(trim(op_key)) > 0),
  method TEXT NOT NULL CHECK (length(trim(method)) > 0),
  payload_hash TEXT NOT NULL CHECK (length(trim(payload_hash)) > 0),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  created_at TEXT NOT NULL
);

CREATE INDEX idx_fm_idempotency_method_created
  ON fm_idempotency (method, created_at);

CREATE TABLE fm_audit (
  id TEXT PRIMARY KEY NOT NULL,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  object_type TEXT NOT NULL,
  object_id TEXT,
  before_hash TEXT,
  after_hash TEXT,
  policy_version TEXT NOT NULL,
  note TEXT
);

CREATE INDEX idx_fm_audit_at ON fm_audit (at);
CREATE INDEX idx_fm_audit_object ON fm_audit (object_type, object_id);

CREATE TABLE fm_tombstone (
  record_id TEXT PRIMARY KEY NOT NULL REFERENCES fm_record(id) ON DELETE RESTRICT,
  action TEXT NOT NULL CHECK (length(trim(action)) > 0),
  at TEXT NOT NULL,
  reason_hash TEXT
);

-- Policy/schema version markers required by the design. schema_migrations is the
-- migration executor's own ledger and is intentionally not an fm_* canonical row.
INSERT INTO fm_meta (key, value) VALUES
  ('schema_version', '1'),
  ('policy_version', 'v1.1');
