-- Rename canonical schema/runtime identifiers from Associative Memory (am_*) to AssocWeave (aw_*).
-- Migrations 001..003 stay untouched (applied checksums are immutable); this migration renames in place.

-- 1) Drop dirty-queue triggers; recreated below against aw_* tables.
DROP TRIGGER IF EXISTS record_index_dirty_record_ai;
DROP TRIGGER IF EXISTS record_index_dirty_record_au;
DROP TRIGGER IF EXISTS record_index_dirty_record_ad;
DROP TRIGGER IF EXISTS record_index_dirty_tombstone_ai;
DROP TRIGGER IF EXISTS record_index_dirty_tombstone_au;
DROP TRIGGER IF EXISTS record_index_dirty_tombstone_ad;

-- 2) Drop old-named indexes (recreated as idx_aw_/uq_aw_).
DROP INDEX IF EXISTS idx_am_appraisal_question_at;
DROP INDEX IF EXISTS idx_am_association_edge_from;
DROP INDEX IF EXISTS idx_am_association_edge_to;
DROP INDEX IF EXISTS idx_am_audit_at;
DROP INDEX IF EXISTS idx_am_audit_object;
DROP INDEX IF EXISTS idx_am_contradiction_state_detected;
DROP INDEX IF EXISTS idx_am_do_not_mention_scope_state_expires;
DROP INDEX IF EXISTS idx_am_encounter_state_ttl;
DROP INDEX IF EXISTS idx_am_evidence_question_state;
DROP INDEX IF EXISTS idx_am_idempotency_method_created;
DROP INDEX IF EXISTS idx_am_inquiry_question_started;
DROP INDEX IF EXISTS idx_am_interest_state;
DROP INDEX IF EXISTS idx_am_question_interest_state;
DROP INDEX IF EXISTS idx_am_question_state_review;
DROP INDEX IF EXISTS idx_am_record_anchor_kind_review;
DROP INDEX IF EXISTS idx_am_record_entry_state_curiosity_touched;
DROP INDEX IF EXISTS idx_am_record_evidence_evidence;
DROP INDEX IF EXISTS idx_am_record_from_question;
DROP INDEX IF EXISTS idx_am_record_state_expires;
DROP INDEX IF EXISTS idx_am_touch_record_at;
DROP INDEX IF EXISTS idx_am_touch_record_success_at;
DROP INDEX IF EXISTS uq_am_association_edge_triple;
DROP INDEX IF EXISTS uq_am_question_live_per_interest;
DROP INDEX IF EXISTS uq_am_touch_op_key;

-- 3) Rename canonical tables am_* -> aw_*.
ALTER TABLE am_association_edge RENAME TO aw_association_edge;
ALTER TABLE am_record_evidence RENAME TO aw_record_evidence;
ALTER TABLE am_do_not_mention RENAME TO aw_do_not_mention;
ALTER TABLE am_contradiction RENAME TO aw_contradiction;
ALTER TABLE am_idempotency RENAME TO aw_idempotency;
ALTER TABLE am_appraisal RENAME TO aw_appraisal;
ALTER TABLE am_encounter RENAME TO aw_encounter;
ALTER TABLE am_tombstone RENAME TO aw_tombstone;
ALTER TABLE am_evidence RENAME TO aw_evidence;
ALTER TABLE am_interest RENAME TO aw_interest;
ALTER TABLE am_question RENAME TO aw_question;
ALTER TABLE am_inquiry RENAME TO aw_inquiry;
ALTER TABLE am_record RENAME TO aw_record;
ALTER TABLE am_audit RENAME TO aw_audit;
ALTER TABLE am_touch RENAME TO aw_touch;
ALTER TABLE am_meta RENAME TO aw_meta;

-- 4) Rename the consumer binding singleton table.
CREATE TABLE IF NOT EXISTS associative_memory_consumer_binding (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  identity_key TEXT NOT NULL
);
ALTER TABLE associative_memory_consumer_binding RENAME TO assoc_weave_consumer_binding;

-- 5) Recreate indexes with new names on the renamed tables.
CREATE INDEX idx_aw_appraisal_question_at ON aw_appraisal (question_id, at);
CREATE INDEX idx_aw_association_edge_from ON aw_association_edge (from_record_id);
CREATE INDEX idx_aw_association_edge_to ON aw_association_edge (to_record_id);
CREATE INDEX idx_aw_audit_at ON aw_audit (at);
CREATE INDEX idx_aw_audit_object ON aw_audit (object_type, object_id);
CREATE INDEX idx_aw_contradiction_state_detected ON aw_contradiction (state, detected_at);
CREATE INDEX idx_aw_do_not_mention_scope_state_expires ON aw_do_not_mention (scope, state, expires_at);
CREATE INDEX idx_aw_encounter_state_ttl ON aw_encounter (state, ttl_at);
CREATE INDEX idx_aw_evidence_question_state ON aw_evidence (question_id, state);
CREATE INDEX idx_aw_idempotency_method_created ON aw_idempotency (method, created_at);
CREATE INDEX idx_aw_inquiry_question_started ON aw_inquiry (question_id, started_at);
CREATE INDEX idx_aw_interest_state ON aw_interest (state);
CREATE INDEX idx_aw_question_interest_state ON aw_question (interest_id, state);
CREATE INDEX idx_aw_question_state_review ON aw_question (state, next_review_at);
CREATE INDEX idx_aw_record_anchor_kind_review ON aw_record (anchor_kind, review_at);
CREATE INDEX idx_aw_record_entry_state_curiosity_touched ON aw_record (entry, state, curiosity_state, last_touched_at);
CREATE INDEX idx_aw_record_evidence_evidence ON aw_record_evidence (evidence_id);
CREATE INDEX idx_aw_record_from_question ON aw_record (from_question_id);
CREATE INDEX idx_aw_record_state_expires ON aw_record (state, expires_at);
CREATE INDEX idx_aw_touch_record_at ON aw_touch (record_id, at DESC);
CREATE INDEX idx_aw_touch_record_success_at ON aw_touch (record_id, success, at);
CREATE UNIQUE INDEX uq_aw_association_edge_triple ON aw_association_edge (from_record_id, to_record_id, relation);
CREATE UNIQUE INDEX uq_aw_question_live_per_interest ON aw_question (interest_id) WHERE state IN ('open', 'in_check');
CREATE UNIQUE INDEX uq_aw_touch_op_key ON aw_touch (op_key);

-- 6) Recreate dirty-queue triggers against aw_record / aw_tombstone.
CREATE TABLE IF NOT EXISTS record_index_dirty (record_id TEXT PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS record_index_dirty_record_ai AFTER INSERT ON aw_record BEGIN INSERT OR IGNORE INTO record_index_dirty(record_id) VALUES (NEW.id); END;
CREATE TRIGGER IF NOT EXISTS record_index_dirty_record_au AFTER UPDATE OF id, gist, her_words, state ON aw_record BEGIN INSERT OR IGNORE INTO record_index_dirty(record_id) VALUES (NEW.id); INSERT OR IGNORE INTO record_index_dirty(record_id) VALUES (OLD.id); END;
CREATE TRIGGER IF NOT EXISTS record_index_dirty_record_ad AFTER DELETE ON aw_record BEGIN INSERT OR IGNORE INTO record_index_dirty(record_id) VALUES (OLD.id); END;
CREATE TRIGGER IF NOT EXISTS record_index_dirty_tombstone_ai AFTER INSERT ON aw_tombstone BEGIN INSERT OR IGNORE INTO record_index_dirty(record_id) VALUES (NEW.record_id); END;
CREATE TRIGGER IF NOT EXISTS record_index_dirty_tombstone_au AFTER UPDATE ON aw_tombstone BEGIN INSERT OR IGNORE INTO record_index_dirty(record_id) VALUES (NEW.record_id); INSERT OR IGNORE INTO record_index_dirty(record_id) VALUES (OLD.record_id); END;
CREATE TRIGGER IF NOT EXISTS record_index_dirty_tombstone_ad AFTER DELETE ON aw_tombstone BEGIN INSERT OR IGNORE INTO record_index_dirty(record_id) VALUES (OLD.record_id); END;

-- 7) Rewrite persisted structured identifiers.
UPDATE aw_record SET policy_version = 'assoc-weave-v1.1-m0' WHERE policy_version = 'associative-memory-v1.1-m0';
UPDATE aw_audit SET policy_version = 'assoc-weave-v1.1-m0' WHERE policy_version = 'associative-memory-v1.1-m0';
UPDATE aw_audit SET object_type = CASE object_type WHEN 'am_record' THEN 'aw_record' WHEN 'am_event_ledger' THEN 'aw_event_ledger' WHEN 'am_sensitive_card' THEN 'aw_sensitive_card' ELSE object_type END WHERE object_type IN ('am_record', 'am_event_ledger', 'am_sensitive_card');
UPDATE aw_meta SET value = replace(value, '"providerId":"associative-memory-m1"', '"providerId":"assoc-weave-m1"') WHERE key LIKE 'transfer.current%' AND instr(value, '"providerId":"associative-memory-m1"') > 0;
UPDATE aw_meta SET value = replace(value, '"associativeMemory":', '"assocWeave":') WHERE key LIKE 'transfer.carry.%' AND instr(value, '"associativeMemory":') > 0;
