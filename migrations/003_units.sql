-- Projection: rebuilt from the ledger. It has no foreign key.
CREATE TABLE units (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    statement TEXT NOT NULL,
    interface TEXT NOT NULL,
    area TEXT NOT NULL,
    scope_write TEXT[] NOT NULL,
    check_id TEXT NOT NULL,
    bundle_sha256 TEXT,
    expect_on_base TEXT NOT NULL,
    level TEXT NOT NULL,
    parallel INTEGER NOT NULL,
    deps TEXT[] NOT NULL,
    time_cap_s INTEGER NOT NULL,
    price INTEGER NOT NULL,
    status TEXT NOT NULL,           -- ready, held, landed
    stop TEXT NOT NULL DEFAULT 'none',
    verified BOOLEAN NOT NULL DEFAULT true,
    next_lease_seq INTEGER NOT NULL DEFAULT 1,
    posted_seq BIGINT NOT NULL,
    dead JSONB NOT NULL DEFAULT '[]'
);
