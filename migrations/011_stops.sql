-- The reason of a block of a unit (`units.stop` is `blocked`), or NULL. The column is part of the units projection.
ALTER TABLE units ADD COLUMN stop_reason TEXT;
