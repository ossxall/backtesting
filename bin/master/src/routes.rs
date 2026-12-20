use std::sync::Arc;

use axum::{
    Router,
    extract::DefaultBodyLimit,
    routing::{get, post},
};

use crate::{handlers, state::AppState};

pub fn app(state: Arc<AppState>) -> Router {
    Router::new()
        .route(
            "/master/create-backtest",
            post(handlers::create_backtest::create_backtest),
        )
        .route("/master/undo", post(handlers::undo::undo))
        .route("/master/datasets", get(handlers::datasets::list))
        .route("/master/next", post(handlers::next::next))
        .route("/master/prev", post(handlers::prev::prev))
        .route("/master/finish", post(handlers::finish::start))
        .route("/master/finish/cancel", post(handlers::finish::cancel))
        .route("/master/replay-to", post(handlers::replay::start))
        .route(
            "/master/replay-to/{replay_id}",
            get(handlers::replay::progress),
        )
        .route(
            "/master/replay-to/{replay_id}/cancel",
            post(handlers::replay::cancel),
        )
        .route(
            "/master/playback",
            get(handlers::playback::settings).post(handlers::playback::set_playing),
        )
        .route(
            "/master/playback/speed",
            post(handlers::playback::set_speed),
        )
        .route(
            "/master/playback/batch-size",
            post(handlers::playback::set_batch_size),
        )
        .route(
            "/master/playback/view-update-limit",
            post(handlers::playback::set_view_update_limit),
        )
        .route("/master/status", get(handlers::status::status))
        .route("/master/ws", get(handlers::updates::websocket))
        .route(
            "/master/engine-state",
            get(handlers::engine_state::engine_state),
        )
        .route(
            "/master/engine-state-at",
            get(handlers::engine_state::engine_state_at),
        )
        .route(
            "/master/portfolio-at",
            get(handlers::engine_state::portfolio_at),
        )
        .route("/master/candles", get(handlers::engine_state::candles))
        .route("/master/chart-bars", get(handlers::chart::chart_bars))
        .route(
            "/master/indicator-values",
            get(handlers::engine_state::indicator_values),
        )
        .route(
            "/master/indicator-markers",
            get(handlers::engine_state::indicator_markers),
        )
        .route(
            "/master/strategy-signals",
            get(handlers::engine_state::strategy_signals),
        )
        .route(
            "/master/execution-intents",
            get(handlers::engine_state::execution_intents),
        )
        .route("/master/back", post(handlers::prev::prev))
        .with_state(state)
}

pub fn runner_app(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/runner/job", get(handlers::runner::job))
        .route("/runner/replay-job", get(handlers::runner::replay_job))
        .route("/runner/heartbeat", post(handlers::runner::heartbeat))
        .route(
            "/runner/replay-heartbeat",
            post(handlers::runner::replay_heartbeat),
        )
        .route(
            "/runner/progress",
            post(handlers::runner::progress).layer(DefaultBodyLimit::max(64 * 1024 * 1024)),
        )
        .route(
            "/runner/replay-progress",
            post(handlers::runner::replay_progress).layer(DefaultBodyLimit::max(64 * 1024 * 1024)),
        )
        .route("/runner/fail", post(handlers::runner::fail))
        .route("/runner/replay-fail", post(handlers::runner::replay_fail))
        .route("/runner/complete", post(handlers::runner::complete))
        .with_state(state)
}
