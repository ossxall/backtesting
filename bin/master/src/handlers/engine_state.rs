use std::sync::Arc;

use axum::{Json, extract::State, http::StatusCode, response::IntoResponse};
use serde::Serialize;
use uuid::Uuid;

use crate::state::AppState;

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

pub async fn engine_state(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match state.recovery_state().await {
        Ok(recovery) => (StatusCode::OK, Json(recovery)).into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorResponse {
                error: format!("could not read engine recovery state: {error:#}"),
            }),
        )
            .into_response(),
    }
}

#[derive(serde::Deserialize)]
pub struct EngineStateAtQuery {
    backtest_id: Uuid,
    index: usize,
}

pub async fn engine_state_at(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(query): axum::extract::Query<EngineStateAtQuery>,
) -> impl IntoResponse {
    match state
        .engine_state_at_cursor(query.backtest_id, query.index)
        .await
    {
        Ok(engine_state) => (StatusCode::OK, Json(engine_state)).into_response(),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}

#[derive(serde::Deserialize)]
pub struct PortfolioAtQuery {
    backtest_id: Uuid,
    index: usize,
}

pub async fn portfolio_at(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(query): axum::extract::Query<PortfolioAtQuery>,
) -> impl IntoResponse {
    match state
        .portfolio_at_cursor(query.backtest_id, query.index)
        .await
    {
        Ok(Some(portfolio)) => (StatusCode::OK, Json(portfolio)).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(ErrorResponse {
                error: "No exact portfolio checkpoint exists at or before this cursor".to_string(),
            }),
        )
            .into_response(),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}

#[derive(serde::Deserialize)]
pub struct CandlesQuery {
    backtest_id: Uuid,
    #[serde(default)]
    from: usize,
    #[serde(default = "default_limit")]
    limit: usize,
}

fn default_limit() -> usize {
    1_000
}

pub async fn candles(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(query): axum::extract::Query<CandlesQuery>,
) -> impl IntoResponse {
    match state
        .candles_page(query.backtest_id, query.from, query.limit)
        .await
    {
        Ok(candles) => (StatusCode::OK, Json(candles)).into_response(),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}

#[derive(serde::Deserialize)]
pub struct IndicatorValuesQuery {
    backtest_id: Uuid,
    #[serde(default)]
    from: usize,
    #[serde(default = "default_limit")]
    limit: usize,
}

pub async fn indicator_values(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(query): axum::extract::Query<IndicatorValuesQuery>,
) -> impl IntoResponse {
    match state
        .indicator_values_page(query.backtest_id, query.from, query.limit)
        .await
    {
        Ok(values) => (StatusCode::OK, Json(values)).into_response(),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}

#[derive(serde::Deserialize)]
pub struct IndicatorMarkersQuery {
    backtest_id: Uuid,
    #[serde(default)]
    from: usize,
    #[serde(default = "default_limit")]
    limit: usize,
}

pub async fn indicator_markers(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(query): axum::extract::Query<IndicatorMarkersQuery>,
) -> impl IntoResponse {
    match state
        .indicator_markers_page(query.backtest_id, query.from, query.limit)
        .await
    {
        Ok(markers) => (StatusCode::OK, Json(markers)).into_response(),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}

#[derive(serde::Deserialize)]
pub struct StrategySignalsQuery {
    backtest_id: Uuid,
    #[serde(default)]
    from: usize,
    #[serde(default = "default_limit")]
    limit: usize,
}

pub async fn strategy_signals(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(query): axum::extract::Query<StrategySignalsQuery>,
) -> impl IntoResponse {
    match state
        .strategy_signals_page(query.backtest_id, query.from, query.limit)
        .await
    {
        Ok(signals) => (StatusCode::OK, Json(signals)).into_response(),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}

#[derive(serde::Deserialize)]
pub struct ExecutionIntentsQuery {
    backtest_id: Uuid,
    #[serde(default)]
    from: usize,
    #[serde(default = "default_limit")]
    limit: usize,
}

pub async fn execution_intents(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(query): axum::extract::Query<ExecutionIntentsQuery>,
) -> impl IntoResponse {
    match state
        .execution_intents_page(query.backtest_id, query.from, query.limit)
        .await
    {
        Ok(intents) => (StatusCode::OK, Json(intents)).into_response(),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}
