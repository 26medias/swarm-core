-- Projection: rebuilt from the ledger. A change of the owner (kind `owner`) or a revert (kind `revert`) that goes
-- through the lander. It has no foreign key.
CREATE TABLE changes (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    account TEXT NOT NULL,
    patch_sha256 TEXT NOT NULL,
    base_commit TEXT NOT NULL,
    title TEXT NOT NULL,
    reverts_unit TEXT,
    reason TEXT,
    path_class TEXT NOT NULL,
    state TEXT NOT NULL,
    commit TEXT,
    created_seq BIGINT NOT NULL
);
