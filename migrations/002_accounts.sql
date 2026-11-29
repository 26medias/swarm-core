-- Projection: rebuilt from the ledger.
CREATE TABLE accounts (
    id TEXT PRIMARY KEY,
    handle TEXT UNIQUE NOT NULL,
    role TEXT NOT NULL,
    created_seq BIGINT NOT NULL
);

-- Operational table: not a projection. A rebuild does not touch it. It has no foreign key.
CREATE TABLE credentials (
    account TEXT PRIMARY KEY,
    token_sha256 TEXT UNIQUE NOT NULL
);
