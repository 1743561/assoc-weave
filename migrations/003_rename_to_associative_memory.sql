-- Rename the canonical schema and runtime identifiers from fish-memory to Associative Memory.
-- Historical migrations 001/002 are intentionally unchanged (checksums are verified);
-- this migration renames their objects in place, for both fresh and already-live databases.

-- 1) Drop the old dirty-queue triggers; they are recreated below against am_* tables.
DROP TRIGGER IF EXISTS record_index_dirty_record_ai;
DROP TRIGGER IF EXISTS record_index_dirty_record_au;
DROP TRIGGER IF EXISTS record_index_dirty_record_ad;
DROP TRIGGER IF EXISTS record_index_dirty_tombstone_ai;
DROP TRIGGER IF EXISTS record_index_dirty_tombstone_au;
DROP TRIGGER IF EXISTS record_index_dirty_tombstone_ad;

-- 2) Drop old-named indexes (recreated with idx_am_/uq_am_ names after the table rename).
DROP INDEX IF EXISTS idx_fm_appraisal_question_at;
DROP INDEX IF EXISTS idx_fm_association_edge_from;
DROP INDEX IF EXISTS idx_fm_association_edge_to;
DROP INDEX IF EXISTS idx_fm_audit_at;
DROP INDEX IF EXISTS idx_fm_audit_object;
DROP INDEX IF EXISTS idx_fm_contradiction_state_detected;
DROP INDEX IF EXISTS idx_fm_do_not_mention_scope_state_expires;
DROP INDEX IF EXISTS idx_fm_encounter_state_ttl;
DROP INDEX IF EXISTS idx_fm_evidence_question_state;
DROP INDEX IF EXISTS idx_fm_idempotency_method_created;
DROP INDEX IF EXISTS idx_fm_inquiry_question_started;
DROP INDEX IF EXISTS idx_fm_interest_state;
DROP INDEX IF EXISTS idx_fm_question_interest_state;
DROP INDEX IF EXISTS idx_fm_question_state_review;
DROP INDEX IF EXISTS idx_fm_record_anchor_kind_review;
DROP INDEX IF EXISTS idx_fm_record_entry_state_curiosity_touched;
DROP INDEX IF EXISTS idx_fm_record_evidence_evidence;
DROP INDEX IF EXISTS idx_fm_record_from_question;
DROP INDEX IF EXISTS idx_fm_record_state_expires;
DROP INDEX IF EXISTS idx_fm_touch_record_at;
DROP INDEX IF EXISTS idx_fm_touch_record_success_at;
DROP INDEX IF EXISTS uq_fm_association_edge_triple;
DROP INDEX IF EXISTS uq_fm_question_live_per_interest;
DROP INDEX IF EXISTS uq_fm_touch_op_key;

-- 3) Rename canonical tables fm_* -> am_*.
ALTER TABLE fm_association_edge RENAME TO am_association_edge;
ALTER TABLE fm_record_evidence RENAME TO am_record_evidence;
ALTER TABLE fm_do_not_mention RENAME TO am_do_not_mention;
ALTER TABLE fm_contradiction RENAME TO am_contradiction;
ALTER TABLE fm_idempotency RENAME TO am_idempotency;
ALTER TABLE fm_appraisal RENAME TO am_appraisal;
ALTER TABLE fm_encounter RENAME TO am_encounter;
ALTER TABLE fm_tombstone RENAME TO am_tombstone;
ALTER TABLE fm_evidence RENAME TO am_evidence;
ALTER TABLE fm_interest RENAME TO am_interest;
ALTER TABLE fm_question RENAME TO am_question;
ALTER TABLE fm_inquiry RENAME TO am_inquiry;
ALTER TABLE fm_record RENAME TO am_record;
ALTER TABLE fm_audit RENAME TO am_audit;
ALTER TABLE fm_touch RENAME TO am_touch;
ALTER TABLE fm_meta RENAME TO am_meta;

-- 4) Rename the consumer binding singleton table. CREATE IF NOT EXISTS keeps fresh databases working.
CREATE TABLE IF NOT EXISTS fish_memory_consumer_binding (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  identity_key TEXT NOT NULL
);
ALTER TABLE fish_memory_consumer_binding RENAME TO associative_memory_consumer_binding;

-- 5) Recreate indexes with new names on the renamed tables.
CREATE INDEX idx_am_appraisal_question_at ON am_appraisal (question_id, at);
CREATE INDEX idx_am_association_edge_from ON am_association_edge (from_record_id);
CREATE INDEX idx_am_association_edge_to ON am_association_edge (to_record_id);
CREATE INDEX idx_am_audit_at ON am_audit (at);
CREATE INDEX idx_am_audit_object ON am_audit (object_type, object_id);
CREATE INDEX idx_am_contradiction_state_detected ON am_contradiction (state, detected_at);
CREATE INDEX idx_am_do_not_mention_scope_state_expires ON am_do_not_mention (scope, state, expires_at);
CREATE INDEX idx_am_encounter_state_ttl ON am_encounter (state, ttl_at);
CREATE INDEX idx_am_evidence_question_state ON am_evidence (question_id, state);
CREATE INDEX idx_am_idempotency_method_created ON am_idempotency (method, created_at);
CREATE INDEX idx_am_inquiry_question_started ON am_inquiry (question_id, started_at);
CREATE INDEX idx_am_interest_state ON am_interest (state);
CREATE INDEX idx_am_question_interest_state ON am_question (interest_id, state);
CREATE INDEX idx_am_question_state_review ON am_question (state, next_review_at);
CREATE INDEX idx_am_record_anchor_kind_review ON am_record (anchor_kind, review_at);
CREATE INDEX idx_am_record_entry_state_curiosity_touched ON am_record (entry, state, curiosity_state, last_touched_at);
CREATE INDEX idx_am_record_evidence_evidence ON am_record_evidence (evidence_id);
CREATE INDEX idx_am_record_from_question ON am_record (from_question_id);
CREATE INDEX idx_am_record_state_expires ON am_record (state, expires_at);
CREATE INDEX idx_am_touch_record_at ON am_touch (record_id, at DESC);
CREATE INDEX idx_am_touch_record_success_at ON am_touch (record_id, success, at);
CREATE UNIQUE INDEX uq_am_association_edge_triple ON am_association_edge (from_record_id, to_record_id, relation);
CREATE UNIQUE INDEX uq_am_question_live_per_interest ON am_question (interest_id) WHERE state IN ('open', 'in_check');
CREATE UNIQUE INDEX uq_am_touch_op_key ON am_touch (op_key);

-- 6) Recreate dirty-queue triggers against am_record / am_tombstone.
CREATE TABLE IF NOT EXISTS record_index_dirty (record_id TEXT PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS record_index_dirty_record_ai AFTER INSERT ON am_record BEGIN INSERT OR IGNORE INTO record_index_dirty(record_id) VALUES (NEW.id); END;
CREATE TRIGGER IF NOT EXISTS record_index_dirty_record_au AFTER UPDATE OF id, gist, her_words, state ON am_record BEGIN INSERT OR IGNORE INTO record_index_dirty(record_id) VALUES (NEW.id); INSERT OR IGNORE INTO record_index_dirty(record_id) VALUES (OLD.id); END;
CREATE TRIGGER IF NOT EXISTS record_index_dirty_record_ad AFTER DELETE ON am_record BEGIN INSERT OR IGNORE INTO record_index_dirty(record_id) VALUES (OLD.id); END;
CREATE TRIGGER IF NOT EXISTS record_index_dirty_tombstone_ai AFTER INSERT ON am_tombstone BEGIN INSERT OR IGNORE INTO record_index_dirty(record_id) VALUES (NEW.record_id); END;
CREATE TRIGGER IF NOT EXISTS record_index_dirty_tombstone_au AFTER UPDATE ON am_tombstone BEGIN INSERT OR IGNORE INTO record_index_dirty(record_id) VALUES (NEW.record_id); INSERT OR IGNORE INTO record_index_dirty(record_id) VALUES (OLD.record_id); END;
CREATE TRIGGER IF NOT EXISTS record_index_dirty_tombstone_ad AFTER DELETE ON am_tombstone BEGIN INSERT OR IGNORE INTO record_index_dirty(record_id) VALUES (OLD.record_id); END;

-- 7) Rewrite persisted structured identifiers (policy version, audit object types, transfer journal).
UPDATE am_record SET policy_version = 'associative-memory-v1.1-m0' WHERE policy_version = 'fish-memory-v1.1-m0';
UPDATE am_audit SET policy_version = 'associative-memory-v1.1-m0' WHERE policy_version = 'fish-memory-v1.1-m0';
UPDATE am_audit SET object_type = CASE object_type WHEN 'fm_record' THEN 'am_record' WHEN 'fm_event_ledger' THEN 'am_event_ledger' WHEN 'fm_sensitive_card' THEN 'am_sensitive_card' ELSE object_type END WHERE object_type IN ('fm_record', 'fm_event_ledger', 'fm_sensitive_card');
UPDATE am_meta SET value = replace(value, '"providerId":"fish-memory-m1"', '"providerId":"associative-memory-m1"') WHERE key LIKE 'transfer.current%' AND instr(value, '"providerId":"fish-memory-m1"') > 0;
UPDATE am_meta SET value = replace(value, '"fishMemory":', '"associativeMemory":') WHERE key LIKE 'transfer.carry.%' AND instr(value, '"fishMemory":') > 0;
