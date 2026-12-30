-- M2-03 (delete cleanup): let a forgotten MemoryRecord have its body scrubbed
-- in the SAME transaction as its tombstone.
--
-- 001_initial.sql has two CHECKs that make a scrubbed forgotten row impossible:
--   * gist must be non-empty for every row;
--   * entry='curiosity' requires non-null, non-blank her_words.
-- SQLite cannot ALTER a CHECK constraint, so fm_record is rebuilt in place with
-- the two checks made conditional on state <> 'forgotten'. Everything else
-- (column order/types/defaults, the generated learned_at column, self FKs,
-- foreign key targets, all four indexes) is identical to 001_initial.sql.
--
-- The migration runner wraps this file in BEGIN IMMEDIATE. Child tables keep
-- their REFERENCES fm_record(id) ON DELETE RESTRICT clauses; the old table can
-- only be dropped while those checks are deferred. SQLite re-checks every
-- foreign key at COMMIT, so a broken rebuild fails and the whole migration
-- rolls back.
--
-- Forget never deletes a canonical row: the record stays with state=forgotten
-- and a fm_tombstone row; only its searchable prose fields become empty.

PRAGMA defer_foreign_keys = ON;

CREATE TABLE fm_record__m2_03 (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL DEFAULT 'episodic'
    CHECK (kind IN ('episodic', 'semantic', 'procedural', 'prospective')),
  entry TEXT NOT NULL DEFAULT 'curiosity' CHECK (entry IN ('curiosity', 'anchor')),
  domain TEXT NOT NULL DEFAULT 'world'
    CHECK (domain IN ('shared', 'task', 'self', 'world')),
  gist TEXT NOT NULL CHECK (state = 'forgotten' OR length(trim(gist)) > 0),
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
  CHECK (
    state = 'forgotten'
    OR entry <> 'curiosity'
    OR (her_words IS NOT NULL AND length(trim(her_words)) > 0)
  ),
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

INSERT INTO fm_record__m2_03 (
  id, kind, entry, domain, gist, her_words, anchor_kind, anchor_source_ref,
  owner_confirmed, review_at, pinned, paused, sensitivity, from_question_id,
  confidence, importance, storage_strength, retrieval_strength, state,
  valid_from, valid_to, expires_at, supersedes, superseded_by, scope,
  proposition_id, curiosity_state, last_touched_at, touch_count, touch_kinds,
  downgraded_at, policy_version, created_at, updated_at
)
SELECT
  id, kind, entry, domain, gist, her_words, anchor_kind, anchor_source_ref,
  owner_confirmed, review_at, pinned, paused, sensitivity, from_question_id,
  confidence, importance, storage_strength, retrieval_strength, state,
  valid_from, valid_to, expires_at, supersedes, superseded_by, scope,
  proposition_id, curiosity_state, last_touched_at, touch_count, touch_kinds,
  downgraded_at, policy_version, created_at, updated_at
FROM fm_record;

DROP TABLE fm_record;
ALTER TABLE fm_record__m2_03 RENAME TO fm_record;

CREATE INDEX idx_fm_record_entry_state_curiosity_touched
  ON fm_record (entry, state, curiosity_state, last_touched_at);
CREATE INDEX idx_fm_record_anchor_kind_review
  ON fm_record (anchor_kind, review_at);
CREATE INDEX idx_fm_record_from_question
  ON fm_record (from_question_id);
CREATE INDEX idx_fm_record_state_expires
  ON fm_record (state, expires_at);

PRAGMA defer_foreign_keys = OFF;
