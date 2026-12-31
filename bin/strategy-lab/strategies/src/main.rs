mod api;
mod bootstrap;

use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use std::{env, net::SocketAddr};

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
    let pool = PgPoolOptions::new()
        .max_connections(10)
        .connect_with(database_options()?)
        .await
        .map_err(|error| format!("could not connect to PostgreSQL: {error}"))?;

    sqlx::migrate!("./migrations")
        .run(&pool)
        .await
        .map_err(|error| format!("could not apply Strategy Lab database migrations: {error}"))?;
    api::ensure_dependency_backfill(&pool)
        .await
        .map_err(|error| {
            format!("could not backfill Strategy Lab indicator dependencies: {error}")
        })?;

    let host = env::var("STRATEGY_LAB_STRATEGIES_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
    let port = env::var("STRATEGY_LAB_STRATEGIES_PORT")
        .unwrap_or_else(|_| "3004".to_owned())
        .parse::<u16>()
        .map_err(|_| "STRATEGY_LAB_STRATEGIES_PORT must be a valid TCP port")?;
    let address: SocketAddr = format!("{host}:{port}").parse().map_err(
        |_| "STRATEGY_LAB_STRATEGIES_HOST and STRATEGY_LAB_STRATEGIES_PORT must form a valid socket address",
    )?;
    let listener = tokio::net::TcpListener::bind(address).await?;

    eprintln!("[strategy-lab-strategies] listening at http://{address}");
    axum::serve(listener, api::router(pool)).await?;
    Ok(())
}

fn database_options() -> Result<PgConnectOptions, Box<dyn std::error::Error>> {
    if let Ok(database_url) = env::var("DATABASE_URL") {
        return database_url
            .parse::<PgConnectOptions>()
            .map_err(|error| format!("DATABASE_URL is invalid: {error}").into());
    }

    let password = env::var("STRATEGY_LAB_DATABASE_PASSWORD").map_err(|_| {
        "DATABASE_URL is unset; set STRATEGY_LAB_DATABASE_PASSWORD to use the default local database connection"
    })?;
    if password.is_empty() {
        return Err("STRATEGY_LAB_DATABASE_PASSWORD must not be empty".into());
    }

    let host = env::var("STRATEGY_LAB_DATABASE_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
    let port = env::var("STRATEGY_LAB_DATABASE_PORT")
        .unwrap_or_else(|_| "5432".to_owned())
        .parse::<u16>()
        .map_err(|_| "STRATEGY_LAB_DATABASE_PORT must be a valid TCP port")?;

    Ok(PgConnectOptions::new()
        .host(&host)
        .port(port)
        .username("strategy_lab_app")
        .password(&password)
        .database("backtest"))
}
