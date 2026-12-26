-- Up Migration
-- A portrait whose file is gone is marked 'missing' and regenerated on the next request.
ALTER TABLE generated_images DROP CONSTRAINT IF EXISTS generated_images_status_check;
ALTER TABLE generated_images ADD CONSTRAINT generated_images_status_check
    CHECK (status IN ('ready', 'blocked', 'failed', 'missing'));

-- Image generations started per day. One upsert per request makes the daily cap atomic, and counts
-- forced regenerations, which replace their generated_images row.
CREATE TABLE IF NOT EXISTS image_generation_days (
    day   DATE PRIMARY KEY,
    used  INTEGER NOT NULL
);

-- Down Migration
DROP TABLE IF EXISTS image_generation_days;
UPDATE generated_images SET status = 'failed' WHERE status = 'missing';
ALTER TABLE generated_images DROP CONSTRAINT IF EXISTS generated_images_status_check;
ALTER TABLE generated_images ADD CONSTRAINT generated_images_status_check
    CHECK (status IN ('ready', 'blocked', 'failed'));
