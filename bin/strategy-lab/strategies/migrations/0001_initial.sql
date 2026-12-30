CREATE SCHEMA IF NOT EXISTS strategy_lab;

CREATE TABLE strategy_lab.strategies (
    id uuid PRIMARY KEY,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
    document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object'),
    revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE UNIQUE INDEX strategies_name_case_insensitive
    ON strategy_lab.strategies (lower(name));
