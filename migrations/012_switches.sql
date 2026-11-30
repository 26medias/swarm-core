-- Operational tables: not projections. A rebuild does not touch them. They have no foreign key.
-- The switches of the parts `issue` and `intake`. (The switch of the lander is `lander_state`.)
CREATE TABLE hub_switches (
    project TEXT NOT NULL,
    part TEXT NOT NULL,
    stopped BOOLEAN NOT NULL,
    cause TEXT,
    PRIMARY KEY (project, part)
);

-- The alerts to the owner.
CREATE TABLE alerts (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    project TEXT NOT NULL,
    kind TEXT NOT NULL,
    data JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL
);
