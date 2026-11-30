-- Projection: rebuilt from the ledger. It has no foreign key.
-- The run of the bundle of a unit on a base commit, made when the owner posts the unit.
CREATE TABLE base_checks (
    base_commit TEXT NOT NULL,
    bundle_sha256 TEXT NOT NULL,
    class TEXT NOT NULL,
    failed_tests JSONB NOT NULL,
    seq BIGINT NOT NULL,
    PRIMARY KEY (base_commit, bundle_sha256)
);
-- The ids of the tests of the bundle that the run on the base reported, in report order.
ALTER TABLE units ADD COLUMN expected_tests TEXT[] NOT NULL DEFAULT '{}';
