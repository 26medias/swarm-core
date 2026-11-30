-- Projection: rebuilt from the ledger. The count of flaky results of each test (the event `check.flaked`).
CREATE TABLE flakes (
    test_id TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    last_seq BIGINT NOT NULL
);
-- The count of INCONCLUSIVE results of a submission. It is part of the submissions projection.
ALTER TABLE submissions ADD COLUMN inconclusive_count INTEGER NOT NULL DEFAULT 0;
