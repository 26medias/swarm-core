-- The repair window of a unit: the account that may repair a rejected patch, and the time when the window ends.
-- Both columns are part of the units projection (a rebuild fills them from the ledger).
ALTER TABLE units ADD COLUMN repair_account TEXT;
ALTER TABLE units ADD COLUMN repair_until TIMESTAMPTZ;
