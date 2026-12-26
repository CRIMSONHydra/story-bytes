-- Up Migration
-- Asset store + hash-based story identity. Asset hrefs are unique per story (two stories may share an
-- image or a file name), never globally.

ALTER TABLE assets DROP CONSTRAINT IF EXISTS assets_href_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_assets_story_href ON assets (story_id, href);

ALTER TABLE stories ADD COLUMN IF NOT EXISTS source_sha256 TEXT;
ALTER TABLE stories ADD COLUMN IF NOT EXISTS source_path TEXT;
ALTER TABLE chapters ADD COLUMN IF NOT EXISTS is_front_matter BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE kg_extraction_runs ADD COLUMN IF NOT EXISTS content_hash TEXT;

-- Chapters that predate origin marking: spine HTML or source rows prove they came from a file.
-- Everything else is protected ('append'), since it may have been added by hand.
UPDATE chapters c
SET metadata = COALESCE(c.metadata, '{}'::jsonb) || jsonb_build_object('origin', CASE
        WHEN EXISTS (SELECT 1 FROM chapter_sources s WHERE s.chapter_id = c.chapter_id)
             OR COALESCE(c.raw_html, '[]'::jsonb) NOT IN ('[]'::jsonb, 'null'::jsonb)
        THEN 'file' ELSE 'append' END)
WHERE NOT COALESCE(c.metadata, '{}'::jsonb) ? 'origin';

-- Down Migration
-- The global UNIQUE (href) is not restored: rows that legitimately share an href may now exist.
ALTER TABLE kg_extraction_runs DROP COLUMN IF EXISTS content_hash;
ALTER TABLE stories DROP COLUMN IF EXISTS source_path;
ALTER TABLE stories DROP COLUMN IF EXISTS source_sha256;
