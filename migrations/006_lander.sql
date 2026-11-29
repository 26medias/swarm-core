-- Operational table: not a projection. A rebuild does not touch it. It has no foreign key.
CREATE TABLE lander_state (
    project TEXT PRIMARY KEY,
    known_head TEXT NOT NULL,
    stopped BOOLEAN NOT NULL DEFAULT false,
    cause TEXT
);
