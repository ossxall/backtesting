ALTER TABLE indicator_lab.catalog
    DROP CONSTRAINT catalog_contract_schema_version_check,
    ADD CONSTRAINT catalog_contract_schema_version_check
        CHECK (contract_schema_version IN (1, 2, 3)),
    DROP CONSTRAINT catalog_output_schema_version_check,
    ADD CONSTRAINT catalog_output_schema_version_check
        CHECK (
            (contract_schema_version = 1 AND output_schema IS NULL)
            OR (
                contract_schema_version IN (2, 3)
                AND output_schema IS NOT NULL
                AND jsonb_typeof(output_schema) = 'object'
            )
        );
