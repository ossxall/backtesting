use sqlx::{Connection, Executor, PgConnection, postgres::PgConnectOptions};

const DATABASE_NAME: &str = "backtest";
const SCHEMA_NAME: &str = "strategy_lab";
const APPLICATION_ROLE: &str = "strategy_lab_app";

pub async fn provision() -> Result<(), Box<dyn std::error::Error>> {
    let admin_url = std::env::var("STRATEGY_LAB_ADMIN_DATABASE_URL").map_err(|_| {
        "STRATEGY_LAB_ADMIN_DATABASE_URL must connect with administrative provisioning privileges"
    })?;
    let app_password = std::env::var("STRATEGY_LAB_DATABASE_PASSWORD")
        .map_err(|_| "STRATEGY_LAB_DATABASE_PASSWORD must be set for role provisioning")?;
    if app_password.is_empty() {
        return Err("STRATEGY_LAB_DATABASE_PASSWORD must not be empty".into());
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

    let schema_sql: String = sqlx::query_scalar(
        "SELECT format('CREATE SCHEMA IF NOT EXISTS %I AUTHORIZATION %I', $1, $2)",
    )
    .bind(SCHEMA_NAME)
    .bind(APPLICATION_ROLE)
    .fetch_one(&mut target_connection)
    .await?;
    target_connection.execute(schema_sql.as_str()).await?;

    let schema_owner_sql: String =
        sqlx::query_scalar("SELECT format('ALTER SCHEMA %I OWNER TO %I', $1, $2)")
            .bind(SCHEMA_NAME)
            .bind(APPLICATION_ROLE)
            .fetch_one(&mut target_connection)
            .await?;
    target_connection.execute(schema_owner_sql.as_str()).await?;

    let schema_grant_sql: String =
        sqlx::query_scalar("SELECT format('GRANT USAGE, CREATE ON SCHEMA %I TO %I', $1, $2)")
            .bind(SCHEMA_NAME)
            .bind(APPLICATION_ROLE)
            .fetch_one(&mut target_connection)
            .await?;
    target_connection.execute(schema_grant_sql.as_str()).await?;

    let indicator_schema_exists: bool =
        sqlx::query_scalar("SELECT to_regnamespace('indicator_lab') IS NOT NULL")
            .fetch_one(&mut target_connection)
            .await?;
    if indicator_schema_exists {
        let schema_read_grant: String = sqlx::query_scalar(
            "SELECT format('GRANT USAGE ON SCHEMA %I TO %I', 'indicator_lab', $1)",
        )
        .bind(APPLICATION_ROLE)
        .fetch_one(&mut target_connection)
        .await?;
        target_connection
            .execute(schema_read_grant.as_str())
            .await?;
    }

    let indicator_catalog_has_code_id: bool = sqlx::query_scalar(
        "SELECT to_regclass('indicator_lab.catalog') IS NOT NULL \
         AND EXISTS ( \
             SELECT 1 FROM information_schema.columns \
             WHERE table_schema = 'indicator_lab' \
               AND table_name = 'catalog' \
               AND column_name = 'code_id' \
         )",
    )
    .fetch_one(&mut target_connection)
    .await?;
    if indicator_catalog_has_code_id {
        let catalog_read_grant: String = sqlx::query_scalar(
            "SELECT format('GRANT SELECT (id, code_id) ON TABLE %I.%I TO %I', 'indicator_lab', 'catalog', $1)",
        )
        .bind(APPLICATION_ROLE)
        .fetch_one(&mut target_connection)
        .await?;
        target_connection
            .execute(catalog_read_grant.as_str())
            .await?;
    }

    let search_path_sql: String = sqlx::query_scalar(
        "SELECT format('ALTER ROLE %I IN DATABASE %I SET search_path TO %I, public', $1, $2, $3)",
    )
    .bind(APPLICATION_ROLE)
    .bind(DATABASE_NAME)
    .bind(SCHEMA_NAME)
    .fetch_one(&mut target_connection)
    .await?;
    target_connection.execute(search_path_sql.as_str()).await?;

    eprintln!(
        "[strategy-lab-strategies] schema {SCHEMA_NAME} in database {DATABASE_NAME} and application role {APPLICATION_ROLE} are provisioned"
    );
    Ok(())
}
