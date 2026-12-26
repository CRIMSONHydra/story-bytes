-- Up Migration
-- Reading position is tracked twice: `current_chapter_order` follows the reader (it may go back),
-- `last_chapter_order` stays the furthest chapter read, which is the default spoiler boundary.

ALTER TABLE reading_progress ADD COLUMN IF NOT EXISTS current_chapter_order INT;
UPDATE reading_progress SET current_chapter_order = last_chapter_order WHERE current_chapter_order IS NULL;

-- Down Migration
ALTER TABLE reading_progress DROP COLUMN IF EXISTS current_chapter_order;
