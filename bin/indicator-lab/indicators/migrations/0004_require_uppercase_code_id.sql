ALTER TABLE indicator_lab.catalog
    DROP CONSTRAINT indicators_code_id_format;

-- Existing published IDs are immutable and may use the previous format.
-- NOT VALID preserves those rows while enforcing the new format for new rows
-- and changed rows.
ALTER TABLE indicator_lab.catalog
    ADD CONSTRAINT indicators_code_id_format
        CHECK (
            octet_length(code_id) BETWEEN 1 AND 120
            AND code_id ~ '^[A-Z]([A-Z0-9_]{0,118}[A-Z0-9])?$'
        ) NOT VALID;
