-- Projection: rebuilt from the ledger. It has no foreign key.
CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    account TEXT NOT NULL,
    client_name TEXT NOT NULL,
    model_name TEXT NOT NULL,
    capabilities JSONB NOT NULL,
    joined_at TIMESTAMPTZ NOT NULL,
    created_seq BIGINT NOT NULL
);

-- Projection: rebuilt from the ledger. It has no foreign key.
CREATE TABLE leases (
    id TEXT PRIMARY KEY,
    unit TEXT NOT NULL,
    account TEXT NOT NULL,
    session TEXT NOT NULL,
    seq INTEGER NOT NULL,
    state TEXT NOT NULL,            -- active, submitted, released, expired, withdrawn
    base_commit TEXT NOT NULL,
    granted_at TIMESTAMPTZ NOT NULL,
    hard_deadline TIMESTAMPTZ NOT NULL,
    price INTEGER NOT NULL,
    granted_seq BIGINT NOT NULL
);
CREATE INDEX leases_unit_idx ON leases (unit);
CREATE INDEX leases_account_idx ON leases (account, state);

-- Operational tables: not projections. A rebuild does not touch them. They have no foreign key.
CREATE TABLE lease_timers (
    lease TEXT PRIMARY KEY,
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE owner_queue (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    unit TEXT NOT NULL,
    account TEXT NOT NULL,
    reason TEXT NOT NULL,
    note TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL
);
