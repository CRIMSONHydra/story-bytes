-- Up Migration
-- Accounts and private libraries. Everything that predates accounts belongs to the local account,
-- which `AUTH_MODE=local` runs as. Its password hash matches no password, so it cannot be logged into.

CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE IF NOT EXISTS accounts (
    account_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email         CITEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    is_admin      BOOLEAN NOT NULL DEFAULT FALSE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO accounts (account_id, email, password_hash, is_admin)
VALUES ('00000000-0000-0000-0000-0000000000a1', 'local@localhost', '!', TRUE)
ON CONFLICT (account_id) DO NOTHING;

-- Only the sha256 of a session token is stored.
CREATE TABLE IF NOT EXISTS sessions (
    token_hash BYTEA PRIMARY KEY,
    account_id UUID NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions (account_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);

-- The default backfills existing rows, and files a row whose writer names no account under the local
-- one, where no logged-in account can see it.
ALTER TABLE users ADD COLUMN IF NOT EXISTS account_id UUID NOT NULL
    DEFAULT '00000000-0000-0000-0000-0000000000a1' REFERENCES accounts(account_id) ON DELETE CASCADE;
ALTER TABLE stories ADD COLUMN IF NOT EXISTS account_id UUID NOT NULL
    DEFAULT '00000000-0000-0000-0000-0000000000a1' REFERENCES accounts(account_id) ON DELETE CASCADE;
ALTER TABLE ingest_jobs ADD COLUMN IF NOT EXISTS account_id UUID NOT NULL
    DEFAULT '00000000-0000-0000-0000-0000000000a1' REFERENCES accounts(account_id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_users_account ON users (account_id);
CREATE INDEX IF NOT EXISTS idx_stories_account ON stories (account_id);
CREATE INDEX IF NOT EXISTS idx_ingest_jobs_account ON ingest_jobs (account_id, created_at DESC);

-- The same file in two libraries is two stories.
ALTER TABLE stories DROP CONSTRAINT IF EXISTS stories_external_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_stories_account_external ON stories (account_id, external_id);

-- NULL for system work. Existing rows are backfilled only when the column is first added.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = current_schema() AND table_name = 'llm_usage'
                     AND column_name = 'account_id') THEN
        ALTER TABLE llm_usage ADD COLUMN account_id UUID REFERENCES accounts(account_id) ON DELETE SET NULL;
        UPDATE llm_usage SET account_id = '00000000-0000-0000-0000-0000000000a1';
    END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_llm_usage_account ON llm_usage (account_id);

-- Portrait generations started per account per day (accounts mode; local mode keeps the one global
-- count in image_generation_days).
CREATE TABLE IF NOT EXISTS image_generation_account_days (
    account_id UUID NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
    day        DATE NOT NULL,
    used       INTEGER NOT NULL,
    PRIMARY KEY (account_id, day)
);

-- Down Migration
-- Fails if two libraries hold the same file, which the old unique key cannot express.
ALTER TABLE llm_usage DROP COLUMN IF EXISTS account_id;
DROP INDEX IF EXISTS uq_stories_account_external;
ALTER TABLE stories ADD CONSTRAINT stories_external_id_key UNIQUE (external_id);
ALTER TABLE ingest_jobs DROP COLUMN IF EXISTS account_id;
ALTER TABLE stories DROP COLUMN IF EXISTS account_id;
ALTER TABLE users DROP COLUMN IF EXISTS account_id;
DROP TABLE IF EXISTS image_generation_account_days;
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS accounts;
