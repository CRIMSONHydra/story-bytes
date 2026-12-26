-- Up Migration
-- Each tracking row records which queue runs it (cancel and timeouts need that) and when it last
-- started (boot reconciliation).

ALTER TABLE ingest_jobs ADD COLUMN IF NOT EXISTS queue TEXT NOT NULL DEFAULT 'ingest';
ALTER TABLE ingest_jobs ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;

UPDATE ingest_jobs SET queue = 'backfill' WHERE queue = 'ingest' AND filename LIKE 'backfill: %';
UPDATE ingest_jobs j SET queue = 'embed-chapter'
FROM chapters c WHERE j.queue = 'ingest' AND c.metadata->>'appendJobId' = j.job_id;

-- Busy check: is anything still queued or running for a story?
CREATE INDEX IF NOT EXISTS idx_ingest_jobs_live_story ON ingest_jobs (story_id)
    WHERE status IN ('queued', 'active');

-- Down Migration
DROP INDEX IF EXISTS idx_ingest_jobs_live_story;
ALTER TABLE ingest_jobs DROP COLUMN IF EXISTS started_at;
ALTER TABLE ingest_jobs DROP COLUMN IF EXISTS queue;
