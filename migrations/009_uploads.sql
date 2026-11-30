-- Operational table: not a projection. A rebuild does not touch it. It has no foreign key.
-- One row for each blob that a lease uploaded. The hub counts the uploads and the bytes of each lease with it,
-- and the bytes of the store. When a lease ends, the hub removes each blob of that lease that no submission
-- references, and its row.
CREATE TABLE uploads (
    lease TEXT NOT NULL,
    patch_sha256 TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (lease, patch_sha256)
);
CREATE INDEX uploads_patch_idx ON uploads (patch_sha256);
