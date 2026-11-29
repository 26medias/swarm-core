-- Projection: rebuilt from the ledger. It has no foreign key.
CREATE TABLE submissions (
    id TEXT PRIMARY KEY,
    unit TEXT NOT NULL,
    lease TEXT NOT NULL,
    account TEXT NOT NULL,
    patch_sha256 TEXT NOT NULL,
    base_commit TEXT NOT NULL,
    state TEXT NOT NULL,            -- queued, checking, accepted, landing, landed, rejected
    state_since TIMESTAMPTZ NOT NULL,
    fault_count INTEGER NOT NULL DEFAULT 0,
    created_seq BIGINT NOT NULL,
    UNIQUE (lease, patch_sha256)
);
CREATE INDEX submissions_account_idx ON submissions (account, created_seq);
CREATE INDEX submissions_unit_idx ON submissions (unit, state);

-- Projection: rebuilt from the ledger. Task 9 fills it. It has no foreign key.
CREATE TABLE verdicts (
    submission TEXT NOT NULL,
    class TEXT NOT NULL,
    reason TEXT,
    guard_code TEXT,
    failures JSONB NOT NULL,
    tests JSONB NOT NULL,
    log_tail TEXT NOT NULL,
    runner TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    created_seq BIGINT PRIMARY KEY
);
CREATE INDEX verdicts_submission_idx ON verdicts (submission, created_seq);

-- Operational table: not a projection. A rebuild does not touch it. It has no foreign key.
CREATE TABLE inbox (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account TEXT NOT NULL,
    kind TEXT NOT NULL,
    data JSONB NOT NULL,
    delivered BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX inbox_account_idx ON inbox (account, delivered);
