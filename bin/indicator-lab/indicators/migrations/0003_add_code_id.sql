ALTER TABLE indicator_lab.catalog
    ADD COLUMN code_id TEXT;

UPDATE indicator_lab.catalog
SET code_id = 'legacy_' || id::text
WHERE code_id IS NULL;

ALTER TABLE indicator_lab.catalog
    ALTER COLUMN code_id SET NOT NULL,
    ADD CONSTRAINT indicators_code_id_format
        CHECK (
            octet_length(code_id) BETWEEN 1 AND 120
            AND code_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$'
        );

CREATE UNIQUE INDEX indicators_code_id_unique_ci
    ON indicator_lab.catalog (lower(code_id));

CREATE FUNCTION indicator_lab.reject_code_id_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.code_id IS DISTINCT FROM OLD.code_id THEN
        RAISE EXCEPTION 'Published indicator code_id is immutable'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER indicators_code_id_immutable
    BEFORE UPDATE OF code_id ON indicator_lab.catalog
    FOR EACH ROW
    EXECUTE FUNCTION indicator_lab.reject_code_id_change();
