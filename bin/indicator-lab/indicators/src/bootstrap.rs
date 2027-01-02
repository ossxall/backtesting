use sqlx::{Connection, Executor, PgConnection, postgres::PgConnectOptions};

const DATABASE_NAME: &str = "backtest";
const SCHEMA_NAME: &str = "indicator_lab";
const LEGACY_SCHEMA_NAME: &str = "indicators";
const APPLICATION_ROLE: &str = "indicators_app";

pub async fn provision() -> Result<(), Box<dyn std::error::Error>> {
    let admin_url = std::env::var("INDICATORS_ADMIN_DATABASE_URL").map_err(|_| {
        "INDICATORS_ADMIN_DATABASE_URL must connect with administrative provisioning privileges"
    })?;
    let app_password = std::env::var("INDICATORS_DATABASE_PASSWORD")
        .map_err(|_| "INDICATORS_DATABASE_PASSWORD must be set for role provisioning")?;
    if app_password.is_empty() {
        return Err("INDICATORS_DATABASE_PASSWORD must not be empty".into());
    }

    let mut connection = None;
    let mut last_connection_error = None;
    for attempt in 0..20 {
        match tokio::time::timeout(
            std::time::Duration::from_secs(2),
            PgConnection::connect(&admin_url),
        )
        .await
        {
            Ok(Ok(connected)) => {
                connection = Some(connected);
                break;
            }
            Ok(Err(error)) => {
                last_connection_error = Some(error.to_string());
                if attempt < 19 {
                    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                }
            }
            Err(_) => {
                last_connection_error = Some("connection attempt timed out".to_owned());
                if attempt < 19 {
                    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                }
            }
        }
    }
    let mut connection = connection.ok_or_else(|| {
        format!(
            "could not connect to PostgreSQL for provisioning after 60 seconds: {}",
            last_connection_error.unwrap_or_else(|| "connection failed".to_owned())
        )
    })?;

    let role_exists: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
            .bind(APPLICATION_ROLE)
            .fetch_one(&mut connection)
            .await?;
    let role_sql: String = if role_exists {
        sqlx::query_scalar(
            "SELECT format(
                'ALTER ROLE %I WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
                $1, $2
            )",
        )
        .bind(APPLICATION_ROLE)
        .bind(&app_password)
        .fetch_one(&mut connection)
        .await?
    } else {
        sqlx::query_scalar(
            "SELECT format(
                'CREATE ROLE %I WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
                $1, $2
            )",
        )
        .bind(APPLICATION_ROLE)
        .bind(&app_password)
        .fetch_one(&mut connection)
        .await?
    };
    connection.execute(role_sql.as_str()).await?;

    let grant_sql: String = sqlx::query_scalar(
        "SELECT format('GRANT CONNECT, TEMPORARY ON DATABASE %I TO %I', $1, $2)",
    )
    .bind(DATABASE_NAME)
    .bind(APPLICATION_ROLE)
    .fetch_one(&mut connection)
    .await?;
    connection.execute(grant_sql.as_str()).await?;

    let target_options: PgConnectOptions = admin_url
        .parse::<PgConnectOptions>()?
        .database(DATABASE_NAME);
    let mut target_connection = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        PgConnection::connect_with(&target_options),
    )
    .await
    .map_err(|_| "timed out connecting to the backtest database")?
    .map_err(|error| format!("could not connect to the backtest database: {error}"))?;
    ensure_indicator_lab_schema(&mut target_connection).await?;
    grant_migration_history_access(&mut target_connection).await?;

    move_migration_history(&mut target_connection).await?;
    ensure_migration_history_table(&mut target_connection).await?;
    prepare_legacy_schema(&mut target_connection).await?;
    merge_legacy_catalog(&mut target_connection).await?;

    let search_path_sql: String = sqlx::query_scalar(
        "SELECT format(
            'ALTER ROLE %I IN DATABASE %I SET search_path TO public, %I',
            $1, $2, $3
        )",
    )
    .bind(APPLICATION_ROLE)
    .bind(DATABASE_NAME)
    .bind(SCHEMA_NAME)
    .fetch_one(&mut target_connection)
    .await?;
    target_connection.execute(search_path_sql.as_str()).await?;

    eprintln!(
        "[indicators-service] data schema {SCHEMA_NAME} and application role {APPLICATION_ROLE} are provisioned in database {DATABASE_NAME}; SQLx migration history is stored in public"
    );
    Ok(())
}

async fn ensure_indicator_lab_schema(
    connection: &mut PgConnection,
) -> Result<(), Box<dyn std::error::Error>> {
    let create_schema_sql: String =
        sqlx::query_scalar("SELECT format('CREATE SCHEMA IF NOT EXISTS %I', $1)")
            .bind(SCHEMA_NAME)
            .fetch_one(&mut *connection)
            .await?;
    connection.execute(create_schema_sql.as_str()).await?;

    // This schema is shared with the Indicator Lab user service, so grant
    // access without changing its owner.
    let grant_sql: String =
        sqlx::query_scalar("SELECT format('GRANT USAGE, CREATE ON SCHEMA %I TO %I', $1, $2)")
            .bind(SCHEMA_NAME)
            .bind(APPLICATION_ROLE)
            .fetch_one(&mut *connection)
            .await?;
    connection.execute(grant_sql.as_str()).await?;
    let strategy_role_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'strategy_lab_app')",
    )
    .fetch_one(&mut *connection)
    .await?;
    if strategy_role_exists {
        let strategy_schema_grant: String =
            sqlx::query_scalar("SELECT format('GRANT USAGE ON SCHEMA %I TO %I', $1, $2)")
                .bind(SCHEMA_NAME)
                .bind("strategy_lab_app")
                .fetch_one(&mut *connection)
                .await?;
        connection.execute(strategy_schema_grant.as_str()).await?;
    }
    Ok(())
}

async fn grant_migration_history_access(
    connection: &mut PgConnection,
) -> Result<(), Box<dyn std::error::Error>> {
    // SQLx stores this service's migration history in public so it cannot
    // collide with the user service's history in indicator_lab.
    let grant_sql: String =
        sqlx::query_scalar("SELECT format('GRANT USAGE, CREATE ON SCHEMA public TO %I', $1)")
            .bind(APPLICATION_ROLE)
            .fetch_one(&mut *connection)
            .await?;
    connection.execute(grant_sql.as_str()).await?;
    Ok(())
}

async fn prepare_legacy_schema(
    connection: &mut PgConnection,
) -> Result<(), Box<dyn std::error::Error>> {
    let initial_migration_applied: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM public._sqlx_migrations \
             WHERE version = 1 AND success \
         )",
    )
    .fetch_one(&mut *connection)
    .await?;
    let legacy_catalog_exists: bool =
        sqlx::query_scalar("SELECT to_regclass('indicators.catalog') IS NOT NULL")
            .fetch_one(&mut *connection)
            .await?;
    if initial_migration_applied || legacy_catalog_exists {
        return Ok(());
    }

    let schema_sql: String = sqlx::query_scalar(
        "SELECT format(
            'CREATE SCHEMA IF NOT EXISTS %I AUTHORIZATION %I',
            $1, $2
        )",
    )
    .bind(LEGACY_SCHEMA_NAME)
    .bind(APPLICATION_ROLE)
    .fetch_one(&mut *connection)
    .await?;
    connection.execute(schema_sql.as_str()).await?;

    let schema_owner_sql: String =
        sqlx::query_scalar("SELECT format('ALTER SCHEMA %I OWNER TO %I', $1, $2)")
            .bind(LEGACY_SCHEMA_NAME)
            .bind(APPLICATION_ROLE)
            .fetch_one(&mut *connection)
            .await?;
    connection.execute(schema_owner_sql.as_str()).await?;

    let schema_grant_sql: String =
        sqlx::query_scalar("SELECT format('GRANT USAGE, CREATE ON SCHEMA %I TO %I', $1, $2)")
            .bind(LEGACY_SCHEMA_NAME)
            .bind(APPLICATION_ROLE)
            .fetch_one(&mut *connection)
            .await?;
    connection.execute(schema_grant_sql.as_str()).await?;
    Ok(())
}

async fn move_migration_history(
    connection: &mut PgConnection,
) -> Result<(), Box<dyn std::error::Error>> {
    let legacy_exists: bool =
        sqlx::query_scalar("SELECT to_regclass('indicators._sqlx_migrations') IS NOT NULL")
            .fetch_one(&mut *connection)
            .await?;
    if !legacy_exists {
        return Ok(());
    }

    let target_exists: bool =
        sqlx::query_scalar("SELECT to_regclass('public._sqlx_migrations') IS NOT NULL")
            .fetch_one(&mut *connection)
            .await?;
    if !target_exists {
        connection
            .execute("ALTER TABLE indicators._sqlx_migrations SET SCHEMA public")
            .await?;
        return Ok(());
    }

    let mut transaction = connection.begin().await?;
    transaction
        .execute(
            "INSERT INTO public._sqlx_migrations \
             (version, description, installed_on, success, checksum, execution_time) \
             SELECT version, description, installed_on, success, checksum, execution_time \
             FROM indicators._sqlx_migrations \
             ON CONFLICT (version) DO NOTHING",
        )
        .await?;

    let conflicting_history: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 \
             FROM indicators._sqlx_migrations AS old \
             LEFT JOIN public._sqlx_migrations AS current USING (version) \
             WHERE current.version IS NULL \
                OR (old.description, old.installed_on, old.success, old.checksum, old.execution_time) \
                   IS DISTINCT FROM \
                   (current.description, current.installed_on, current.success, current.checksum, current.execution_time) \
         )",
    )
    .fetch_one(&mut *transaction)
    .await?;
    if conflicting_history {
        transaction.rollback().await?;
        return Err(
            "both indicators._sqlx_migrations and public._sqlx_migrations exist with conflicting records; reconcile them before starting the indicators service"
                .into(),
        );
    }

    transaction
        .execute("DROP TABLE indicators._sqlx_migrations")
        .await?;
    transaction.commit().await?;
    Ok(())
}

async fn ensure_migration_history_table(
    connection: &mut PgConnection,
) -> Result<(), Box<dyn std::error::Error>> {
    let table_exists: bool =
        sqlx::query_scalar("SELECT to_regclass('public._sqlx_migrations') IS NOT NULL")
            .fetch_one(&mut *connection)
            .await?;
    if !table_exists {
        connection
            .execute(
                "CREATE TABLE IF NOT EXISTS public._sqlx_migrations ( \
                 version BIGINT PRIMARY KEY, \
                 description TEXT NOT NULL, \
                 installed_on TIMESTAMPTZ NOT NULL DEFAULT now(), \
                 success BOOLEAN NOT NULL, \
                 checksum BYTEA NOT NULL, \
                 execution_time BIGINT NOT NULL \
             )",
            )
            .await?;
        let owner_sql: String = sqlx::query_scalar(
            "SELECT format('ALTER TABLE public._sqlx_migrations OWNER TO %I', $1)",
        )
        .bind(APPLICATION_ROLE)
        .fetch_one(&mut *connection)
        .await?;
        connection.execute(owner_sql.as_str()).await?;
    } else {
        let owner: String = sqlx::query_scalar(
            "SELECT pg_get_userbyid(c.relowner) \
             FROM pg_class AS c \
             JOIN pg_namespace AS n ON n.oid = c.relnamespace \
             WHERE n.nspname = 'public' AND c.relname = '_sqlx_migrations'",
        )
        .fetch_one(&mut *connection)
        .await?;
        if owner != APPLICATION_ROLE {
            return Err(
                format!(
                    "public._sqlx_migrations already exists and is owned by {owner:?}, not {APPLICATION_ROLE:?}; refusing to take over another service's migration history"
                )
                .into(),
            );
        }
    }
    Ok(())
}

async fn merge_legacy_catalog(
    connection: &mut PgConnection,
) -> Result<(), Box<dyn std::error::Error>> {
    let legacy_exists: bool =
        sqlx::query_scalar("SELECT to_regclass('indicators.catalog') IS NOT NULL")
            .fetch_one(&mut *connection)
            .await?;
    let target_exists: bool =
        sqlx::query_scalar("SELECT to_regclass('indicator_lab.catalog') IS NOT NULL")
            .fetch_one(&mut *connection)
            .await?;
    if !legacy_exists || !target_exists {
        return Ok(());
    }

    let mut transaction = connection.begin().await?;
    let target_has_code_id: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM information_schema.columns \
             WHERE table_schema = 'indicator_lab' \
               AND table_name = 'catalog' \
               AND column_name = 'code_id' \
         )",
    )
    .fetch_one(&mut *transaction)
    .await?;
    let target_has_output_schema: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM information_schema.columns \
             WHERE table_schema = 'indicator_lab' \
               AND table_name = 'catalog' \
               AND column_name = 'output_schema' \
         )",
    )
    .fetch_one(&mut *transaction)
    .await?;
    let legacy_has_output_schema: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM information_schema.columns \
             WHERE table_schema = 'indicators' \
               AND table_name = 'catalog' \
               AND column_name = 'output_schema' \
         )",
    )
    .fetch_one(&mut *transaction)
    .await?;
    if legacy_has_output_schema && !target_has_output_schema {
        transaction.rollback().await?;
        return Err(
            "indicators.catalog contains output schemas but indicator_lab.catalog has not applied the output-schema migration; migrate the target catalog before merging"
                .into(),
        );
    }

    let output_schema_columns = if target_has_output_schema {
        ", output_schema"
    } else {
        ""
    };
    let output_schema_values = if target_has_output_schema && legacy_has_output_schema {
        ", output_schema"
    } else if target_has_output_schema {
        ", NULL"
    } else {
        ""
    };
    let insert_sql = if target_has_code_id {
        format!(
            "INSERT INTO indicator_lab.catalog \
             (id, code_id, name, description, contract_ts, source_sha256, contract_schema_version, created_at{output_schema_columns}) \
             SELECT id, 'LEGACY_' || replace(upper(id::text), '-', '_'), name, description, contract_ts, source_sha256, contract_schema_version, created_at{output_schema_values} \
             FROM indicators.catalog ON CONFLICT DO NOTHING"
        )
    } else {
        format!(
            "INSERT INTO indicator_lab.catalog \
             (id, name, description, contract_ts, source_sha256, contract_schema_version, created_at{output_schema_columns}) \
             SELECT id, name, description, contract_ts, source_sha256, contract_schema_version, created_at{output_schema_values} \
             FROM indicators.catalog ON CONFLICT DO NOTHING"
        )
    };
    transaction.execute(insert_sql.as_str()).await?;

    let output_schema_comparison = if target_has_output_schema {
        if legacy_has_output_schema {
            "AND current.output_schema IS NOT DISTINCT FROM old.output_schema"
        } else {
            "AND current.output_schema IS NULL"
        }
    } else {
        ""
    };
    let unresolved_rows: bool = sqlx::query_scalar(
        &format!("SELECT EXISTS ( \
             SELECT 1 \
             FROM indicators.catalog AS old \
             WHERE NOT EXISTS ( \
                 SELECT 1 \
                 FROM indicator_lab.catalog AS current \
                 WHERE current.id = old.id \
                   AND current.name IS NOT DISTINCT FROM old.name \
                   AND current.description IS NOT DISTINCT FROM old.description \
                   AND current.contract_ts IS NOT DISTINCT FROM old.contract_ts \
                    AND current.source_sha256 IS NOT DISTINCT FROM old.source_sha256 \
                    AND current.contract_schema_version IS NOT DISTINCT FROM old.contract_schema_version \
                    AND current.created_at IS NOT DISTINCT FROM old.created_at \
                    {output_schema_comparison} \
              ) \
          )"),
    )
    .fetch_one(&mut *transaction)
    .await?;
    let duplicate_code_ids = if target_has_code_id {
        " UNION ALL SELECT 1 FROM indicator_lab.catalog GROUP BY lower(code_id) HAVING count(*) > 1"
    } else {
        ""
    };
    let duplicate_query = format!(
        "SELECT EXISTS ( \
             SELECT 1 FROM indicator_lab.catalog \
             GROUP BY lower(btrim(name)) HAVING count(*) > 1 \
             UNION ALL \
             SELECT 1 FROM indicator_lab.catalog \
             GROUP BY source_sha256 HAVING count(*) > 1 \
             {duplicate_code_ids} \
          )"
    );
    let duplicate_catalog_keys: bool = sqlx::query_scalar(&duplicate_query)
        .fetch_one(&mut *transaction)
        .await?;
    if unresolved_rows || duplicate_catalog_keys {
        transaction.rollback().await?;
        return Err(
            "both indicators.catalog and indicator_lab.catalog contain records that cannot be merged without ambiguity; no catalog data was changed, reconcile the tables before starting the indicators service"
                .into(),
        );
    }

    transaction.execute("DROP TABLE indicators.catalog").await?;
    transaction.commit().await?;
    eprintln!(
        "[indicators-service] safely merged the legacy indicators.catalog table into indicator_lab.catalog"
    );
    Ok(())
}
