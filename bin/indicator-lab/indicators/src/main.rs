mod api;
mod bootstrap;

use reqwest::Client;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use std::{env, net::SocketAddr, time::Duration};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    load_env_file()?;

    match env::args().nth(1).as_deref() {
        Some("bootstrap") => bootstrap::provision().await?,
        Some("serve") | None => serve().await?,
        Some(command) => {
            return Err(format!("unknown command {command:?}; use `serve` or `bootstrap`").into());
        }
    }

    Ok(())
}

fn load_env_file() -> Result<(), dotenvy::Error> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(".env");
    if path.is_file() {
        dotenvy::from_path(path)?;
    }
    Ok(())
}

async fn serve() -> Result<(), Box<dyn std::error::Error>> {
    let database_options = database_options()?;
    let pool = PgPoolOptions::new()
        .max_connections(10)
        .connect_with(database_options)
        .await
        .map_err(|error| format!("could not connect to PostgreSQL: {error}"))?;

    sqlx::migrate!("./migrations")
        .run(&pool)
        .await
        .map_err(|error| format!("could not apply indicators database migrations: {error}"))?;
    grant_strategy_catalog_access(&pool).await?;

    if let Err(error) = sqlx::query("DROP SCHEMA IF EXISTS indicators RESTRICT")
        .execute(&pool)
        .await
    {
        eprintln!(
            "[indicators-service] legacy schema indicators could not be removed safely: {error}"
        );
    }

    let compiler_url = env::var("INDICATORS_COMPILER_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:4174/api/compile".to_owned());
    let compiler_client = Client::builder().timeout(Duration::from_secs(60)).build()?;

    let host = env::var("INDICATORS_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
    let port = env::var("INDICATORS_PORT")
        .unwrap_or_else(|_| "3003".to_owned())
        .parse::<u16>()
        .map_err(|_| "INDICATORS_PORT must be a valid TCP port")?;
    let address: SocketAddr = format!("{host}:{port}")
        .parse()
        .map_err(|_| "INDICATORS_HOST and INDICATORS_PORT must form a valid socket address")?;
    let listener = tokio::net::TcpListener::bind(address).await?;

    eprintln!("[indicators-service] listening at http://{address}");
    axum::serve(listener, api::router(pool, compiler_client, compiler_url)).await?;
    Ok(())
}

async fn grant_strategy_catalog_access(
    pool: &sqlx::PgPool,
) -> Result<(), Box<dyn std::error::Error>> {
    let strategy_role_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'strategy_lab_app')",
    )
    .fetch_one(pool)
    .await?;
    if strategy_role_exists {
        sqlx::query(
            "GRANT SELECT (id, code_id) ON TABLE indicator_lab.catalog TO strategy_lab_app",
        )
        .execute(pool)
        .await?;
    }
    Ok(())
}

fn database_options() -> Result<PgConnectOptions, Box<dyn std::error::Error>> {
    if let Ok(database_url) = env::var("INDICATORS_DATABASE_URL") {
        return database_url
            .parse::<PgConnectOptions>()
            .map_err(|error| format!("INDICATORS_DATABASE_URL is invalid: {error}").into());
    }

    let password = env::var("INDICATORS_DATABASE_PASSWORD").map_err(|_| {
        "INDICATORS_DATABASE_URL is unset; set INDICATORS_DATABASE_PASSWORD to use the default local database connection"
    })?;
    if password.is_empty() {
        return Err("INDICATORS_DATABASE_PASSWORD must not be empty".into());
    }

    let host = env::var("INDICATORS_DATABASE_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
    let port = env::var("INDICATORS_DATABASE_PORT")
        .unwrap_or_else(|_| "5432".to_owned())
        .parse::<u16>()
        .map_err(|_| "INDICATORS_DATABASE_PORT must be a valid TCP port")?;

    Ok(PgConnectOptions::new()
        .host(&host)
        .port(port)
        .username("indicators_app")
        .password(&password)
        .database("backtest"))
}
