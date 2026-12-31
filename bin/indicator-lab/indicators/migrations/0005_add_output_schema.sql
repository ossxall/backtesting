ALTER TABLE indicator_lab.catalog
    ADD COLUMN output_schema JSONB;

ALTER TABLE indicator_lab.catalog
    DROP CONSTRAINT catalog_contract_schema_version_check,
    ADD CONSTRAINT catalog_contract_schema_version_check
        CHECK (contract_schema_version IN (1, 2)),
    ADD CONSTRAINT catalog_output_schema_version_check
        CHECK (
            (contract_schema_version = 1 AND output_schema IS NULL)
            OR (
                contract_schema_version = 2
                AND output_schema IS NOT NULL
                AND jsonb_typeof(output_schema) = 'object'
            )
        );

CREATE FUNCTION indicator_lab.reject_contract_metadata_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF (NEW.contract_ts, NEW.source_sha256, NEW.contract_schema_version, NEW.output_schema)
        IS DISTINCT FROM
       (OLD.contract_ts, OLD.source_sha256, OLD.contract_schema_version, OLD.output_schema)
    THEN
        RAISE EXCEPTION 'Published indicator contract metadata is immutable'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER indicators_contract_metadata_immutable
    BEFORE UPDATE OF contract_ts, source_sha256, contract_schema_version, output_schema
    ON indicator_lab.catalog
    FOR EACH ROW
    EXECUTE FUNCTION indicator_lab.reject_contract_metadata_change();
