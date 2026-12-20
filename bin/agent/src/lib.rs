mod api;
mod chat_provider;
mod config;
mod embeddings;
mod engine_validation;
mod knowledge;
mod provider;
mod provider_pacing;
mod resources;
mod store;
mod subagents;
mod tools;
mod utils;
mod workflow;

use anyhow::{Context, Result};
use backtesting_memory::MemoryStore;
use std::{env, net::SocketAddr, path::PathBuf, sync::Arc};
use tokio::net::TcpListener;

/// Starts the local backtesting agent service.
pub async fn run() -> Result<()> {
    let config_path = env::var_os("AGENT_CONFIG")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("bin/agent/config.toml"));
    let config = config::Config::load(&config_path)
        .with_context(|| format!("could not load {}", config_path.display()))?;
    let session_token = env::var(&config.agent.session_token_env)
        .with_context(|| format!("{} is required", config.agent.session_token_env))?;
    if session_token.len() < 32 {
        anyhow::bail!("agent session token must contain at least 32 bytes");
    }

    let db_path = env::var_os("AGENT_DATABASE")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("bin/agent/data/agent.sqlite3"));
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let store = store::Store::open(
        &db_path,
        config.resources.sqlite_cache_bytes,
        config.resources.knowledge_db_max_bytes,
    )?;
    let memory_db_path = env::var_os("AGENT_MEMORY_DATABASE")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("bin/agent/memory/data/memory.sqlite3"));
    let memory_store = MemoryStore::open(&memory_db_path)
        .with_context(|| format!("could not open {}", memory_db_path.display()))?;
    let embedding_client =
        if config.active_profile == "development" && config.memory.embeddings_enabled {
            match env::var(&config.memory.embedding_api_key_env) {
                Ok(api_key) if !api_key.trim().is_empty() => {
                    embeddings::EmbeddingClient::new(&config.memory, Some(api_key))?
                }
                _ => {
                    eprintln!(
                        "{} is unset; semantic memory search is disabled",
                        config.memory.embedding_api_key_env
                    );
                    None
                }
            }
        } else {
            None
        };
    let memory_agent = subagents::memory::MemoryAgent::new(memory_store, embedding_client);
    store.extend_pending_proposal_ttl(config.agent.proposal_ttl_seconds)?;
    store.interrupted_operations()?;
    let metadata_retention_days = config
        .knowledge
        .metadata_retention_days
        .min(config.storage.log_retention_days);
    store.cleanup_expired(metadata_retention_days)?;
    match knowledge::index_local_sources(&store) {
        Ok(count) => eprintln!("indexed {count} local knowledge documents"),
        Err(_) => {
            eprintln!("local knowledge indexing failed; generation will have reduced context")
        }
    }
    subagents::engine_architecture::spawn(Arc::new(config.clone()), store.clone());
    let maintenance_store = store.clone();
    subagents::spawn_expired_cleanup(maintenance_store, metadata_retention_days);
    memory_agent.spawn_observer(Arc::new(config.clone()), store.clone());
    let app = api::router(Arc::new(api::AppState::new(
        config.clone(),
        session_token,
        store,
        memory_agent,
    )));

    let memory = resources::memory_limit_status(&config.resources);
    if memory.guaranteed {
        eprintln!(
            "cgroups v2 memory limits detected (memory.max={}, memory.high={})",
            memory.hard_limit_bytes.unwrap_or_default(),
            memory.high_limit_bytes.unwrap_or_default()
        );
    } else {
        eprintln!(
            "WARNING: the 500 MB agent memory budget is not guaranteed by the current cgroup; observed memory.max={:?}, memory.high={:?}",
            memory.hard_limit_bytes, memory.high_limit_bytes
        );
    }

    let address: SocketAddr = format!("{}:{}", config.agent.listen_host, config.agent.listen_port)
        .parse()
        .context("invalid agent listen address")?;
    if !address.ip().is_loopback() {
        anyhow::bail!("the agent must listen on a loopback address only");
    }
    let listener = TcpListener::bind(address).await?;
    eprintln!(
        "backtesting-agent listening on http://{} (memory limit is externally enforced only when launched in a constrained cgroup)",
        address
    );
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}
