-- The commit of the landing of a unit, and the end of its suspect time. Both columns are part of the units
-- projection (a rebuild fills them from the ledger). The first backfill covers rows that exist before this migration.
ALTER TABLE units ADD COLUMN landed_commit TEXT;
ALTER TABLE units ADD COLUMN suspect_until TIMESTAMPTZ;
UPDATE units SET landed_commit = (
    SELECT l.data->>'commit' FROM ledger l WHERE l.type = 'unit.landed' AND l.subject = units.id ORDER BY l.seq DESC LIMIT 1
);
-- Operational column, not a projection. The `known_head` from before the lander stopped on a foreign commit.
-- `reconcile` moves `known_head` also when it stops, so the resume of the lander reads its range from here.
ALTER TABLE lander_state ADD COLUMN stopped_from TEXT;
