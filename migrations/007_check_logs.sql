-- Operational table: not a projection. A rebuild does not touch it. It has no foreign key.
-- It holds the log tail of a verdict. The log tail is output of the project code, so it stays out of the ledger.
CREATE TABLE check_logs (
    verdict_seq BIGINT PRIMARY KEY,
    submission TEXT NOT NULL,
    log_tail TEXT NOT NULL
);
ALTER TABLE verdicts DROP COLUMN log_tail;
