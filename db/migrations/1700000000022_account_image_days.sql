-- Up Migration
-- The per-account portrait count was added to migration 018 after that file first existed, and a database
-- that ran the earlier copy never runs it again. A no-op everywhere else.
CREATE TABLE IF NOT EXISTS image_generation_account_days (
    account_id UUID NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
    day        DATE NOT NULL,
    used       INTEGER NOT NULL,
    PRIMARY KEY (account_id, day)
);

-- Down Migration
-- Nothing: the table belongs to migration 018, whose own down step drops it.
