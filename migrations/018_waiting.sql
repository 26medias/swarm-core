-- The end of the wait for a human (a projection column). `submission.waiting` sets it, and the sweep of the holds
-- reads it. A rebuild fills it from the ledger.
ALTER TABLE submissions ADD COLUMN wait_until TIMESTAMPTZ;
