-- Whether a verdict counts against the account of the author. A verdict for a fault of the hub (a missing input of
-- the lander) does not count. The column is part of the verdicts projection (a rebuild fills it from the ledger).
ALTER TABLE verdicts ADD COLUMN counts_against_account BOOLEAN NOT NULL DEFAULT true;
