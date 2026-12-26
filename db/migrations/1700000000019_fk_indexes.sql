-- Up Migration
-- Indexes for foreign keys that no index led with: without them every cascade or SET NULL from the
-- referenced row scans the whole table. Also drops a plain index duplicated by the unique index
-- uq_chapters_story_order on the same columns.
CREATE INDEX IF NOT EXISTS idx_kg_evidence_story ON kg_evidence (story_id);
CREATE INDEX IF NOT EXISTS idx_kg_evidence_block ON kg_evidence (block_id);
CREATE INDEX IF NOT EXISTS idx_kg_beats_block ON kg_thread_beats (block_id);
CREATE INDEX IF NOT EXISTS idx_foreshadow_setup_block ON kg_foreshadow_links (setup_block_id);
CREATE INDEX IF NOT EXISTS idx_kg_event_participants_entity ON kg_event_participants (entity_id);
CREATE INDEX IF NOT EXISTS idx_annotations_chapter ON annotations (chapter_id);
CREATE INDEX IF NOT EXISTS idx_annotations_block ON annotations (block_id);
DROP INDEX IF EXISTS idx_chapters_story_order;

-- Down Migration
CREATE INDEX IF NOT EXISTS idx_chapters_story_order ON chapters (story_id, chapter_order);
DROP INDEX IF EXISTS idx_annotations_block;
DROP INDEX IF EXISTS idx_annotations_chapter;
DROP INDEX IF EXISTS idx_kg_event_participants_entity;
DROP INDEX IF EXISTS idx_foreshadow_setup_block;
DROP INDEX IF EXISTS idx_kg_beats_block;
DROP INDEX IF EXISTS idx_kg_evidence_block;
DROP INDEX IF EXISTS idx_kg_evidence_story;
