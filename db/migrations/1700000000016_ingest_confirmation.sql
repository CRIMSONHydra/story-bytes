-- Up Migration
-- An upload without chapter breaks waits for the uploader to say what it is (a chapter of an existing
-- story, or a volume of its own). `extracted_json` is the path of the kept extraction output.

ALTER TABLE ingest_jobs DROP CONSTRAINT IF EXISTS ingest_jobs_status_check;
ALTER TABLE ingest_jobs ADD CONSTRAINT ingest_jobs_status_check CHECK (status IN
    ('queued', 'active', 'awaiting_confirmation', 'completed', 'failed', 'cancelled'));
ALTER TABLE ingest_jobs ADD COLUMN IF NOT EXISTS extracted_json TEXT;
ALTER TABLE ingest_jobs ADD COLUMN IF NOT EXISTS suggestion JSONB;
-- Set once, when the job first waits: a failed load that returns it does not restart the 7 days.
ALTER TABLE ingest_jobs ADD COLUMN IF NOT EXISTS awaiting_since TIMESTAMPTZ;

-- Down Migration
ALTER TABLE ingest_jobs DROP COLUMN IF EXISTS awaiting_since;
UPDATE ingest_jobs SET status = 'cancelled' WHERE status = 'awaiting_confirmation';
ALTER TABLE ingest_jobs DROP CONSTRAINT IF EXISTS ingest_jobs_status_check;
ALTER TABLE ingest_jobs ADD CONSTRAINT ingest_jobs_status_check CHECK (status IN
    ('queued', 'active', 'completed', 'failed', 'cancelled'));
ALTER TABLE ingest_jobs DROP COLUMN IF EXISTS suggestion;
ALTER TABLE ingest_jobs DROP COLUMN IF EXISTS extracted_json;
