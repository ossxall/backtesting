use std::{
    collections::{HashMap, HashSet},
    env, fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicBool, AtomicU8, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{Mutex, Notify, broadcast};
use uuid::Uuid;

use crate::chart::{self, ChartAggregationCache, ChartBarsPage};
use crate::dataset::{self, Candle};
use crate::storage::{
    AppStateRecord, CursorRequestRecord, EngineFailureRecord, ExecutionRecord,
    IndicatorMarkerRecord, IndicatorRecord, OutboxRecord, RedisStore, SignalRecord, execute_atomic,
};

const ENGINE_WAIT_TIMEOUT: Duration = Duration::from_secs(30);
const PUBLISH_RETRY_SECONDS: i64 = 5;
const MAX_ENGINE_RESULT_ATTEMPTS: i64 = 5;
const ENGINE_STATE_SCHEMA_VERSION: u64 = 2;
// Keep in sync with ENGINE_SEMANTICS_VERSION in bin/engine/src/state/engine-state.ts.
const ENGINE_SEMANTICS_VERSION: u64 = 1;
const DEFAULT_ADVANCE_BATCH_SIZE: usize = 1;
const MIN_ADVANCE_BATCH_SIZE: usize = 1;
const MAX_ADVANCE_BATCH_SIZE: usize = 1_000;
const MAX_FINISH_BATCH_SIZE: usize = MAX_ADVANCE_BATCH_SIZE * 100;
const MAX_ENGINE_INDICATOR_VALUES: usize = MAX_FINISH_BATCH_SIZE * 24;
const MAX_INDICATOR_MARKERS_PER_UPDATE: usize = 16;
const MAX_ENGINE_INDICATOR_MARKERS: usize =
    MAX_FINISH_BATCH_SIZE * 24 * MAX_INDICATOR_MARKERS_PER_UPDATE;
const MAX_ENGINE_STRATEGY_SIGNALS: usize = MAX_FINISH_BATCH_SIZE * 4;
const MAX_ENGINE_EXECUTION_INTENTS: usize = MAX_FINISH_BATCH_SIZE * 5;
const PROCESSING_CHUNK_INDICATOR_LIMIT: usize = 5_000 * 24;
const PROCESSING_CHUNK_MARKER_LIMIT: usize = 5_000 * 24 * MAX_INDICATOR_MARKERS_PER_UPDATE;
const PROCESSING_CHUNK_SIGNAL_LIMIT: usize = 5_000 * 4;
const PROCESSING_CHUNK_EXECUTION_LIMIT: usize = 5_000 * 5;
const PROCESSING_CHUNK_PORTFOLIO_SNAPSHOT_LIMIT: usize = 5_000;
const RUNNER_LEASE_DURATION: Duration = Duration::from_secs(60);
const VIEW_UPDATE_INTERVAL: Duration = Duration::from_millis(100);

#[derive(Debug)]
pub(crate) struct PendingCursorEvent {
    pub id: i64,
    pub event_id: Uuid,
    pub payload: Vec<u8>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CursorOperation {
    Reset,
    Advance,
    Restore,
    Replay,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct CursorEvent {
    schema_version: u8,
    event_id: Uuid,
    op_seq: i64,
    event_type: String,
    operation: CursorOperation,
    state: BacktestView,
    #[serde(default)]
    candles: Vec<IndexedCandle>,
    base_engine_state: Option<Value>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct EngineResult {
    pub schema_version: u8,
    pub event_id: Uuid,
    pub op_seq: i64,
    pub backtest_id: Option<String>,
    pub cursor_index: Option<usize>,
    #[serde(default)]
    pub engine_state: Option<Value>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub indicator_values: Vec<Value>,
    #[serde(default)]
    pub indicator_markers: Vec<Value>,
    #[serde(default)]
    pub strategy_signals: Vec<Value>,
    #[serde(default)]
    pub execution_intents: Vec<Value>,
    #[serde(default)]
    pub portfolio_snapshots: Vec<Value>,
}

#[derive(Debug)]
struct CursorRequest {
    event_id: Option<Uuid>,
    response: Option<BacktestView>,
    error: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum EngineResultFailureDisposition {
    Retry,
    Failed,
    Unmatched,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BacktestStatus {
    Idle,
    Ready,
}

impl BacktestStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Ready => "ready",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BacktestView {
    pub status: BacktestStatus,
    pub backtest_id: Option<Uuid>,
    #[serde(default = "builtin_revision")]
    pub revision_id: String,
    pub symbol: Option<String>,
    pub dataset_sha256: Option<String>,
    /// `None` means the cursor is before the first candle.
    pub index: Option<usize>,
    pub size: usize,
    pub can_prev: bool,
    pub can_next: bool,
    pub candle: Option<Candle>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FinishStatus {
    Queued,
    Running,
    Cancelling,
    Cancelled,
    Completed,
    Failed,
}

impl FinishStatus {
    fn is_active(&self) -> bool {
        matches!(self, Self::Queued | Self::Running | Self::Cancelling)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct FinishProgress {
    pub finish_id: Uuid,
    pub status: FinishStatus,
    pub start_index: usize,
    pub processed_index: Option<usize>,
    pub total: usize,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct FinishJob {
    progress: FinishProgress,
    idempotency_key: Uuid,
    backtest_id: Uuid,
    revision_id: String,
    symbol: String,
    dataset_sha256: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct RunnerJob {
    pub finish_id: Uuid,
    pub claim_token: Uuid,
    pub backtest_id: Uuid,
    pub revision_id: String,
    pub symbol: String,
    pub dataset_sha256: String,
    pub size: usize,
    pub cursor_index: Option<usize>,
    pub engine_state: Value,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ReplayStatus {
    Queued,
    Running,
    Completed,
    Failed,
    Cancelled,
}

impl ReplayStatus {
    fn is_active(&self) -> bool {
        matches!(self, Self::Queued | Self::Running)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ReplayProgress {
    pub replay_id: Uuid,
    pub status: ReplayStatus,
    pub target_index: usize,
    pub processed_index: Option<usize>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct ReplayJob {
    progress: ReplayProgress,
    idempotency_key: Uuid,
    backtest_id: Uuid,
    revision_id: String,
    symbol: String,
    dataset_sha256: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct ReplayRunnerJob {
    pub replay_id: Uuid,
    pub claim_token: Uuid,
    pub target_index: usize,
    pub backtest_id: Uuid,
    pub revision_id: String,
    pub symbol: String,
    pub dataset_sha256: String,
    pub size: usize,
    pub cursor_index: Option<usize>,
    pub engine_state: Value,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RunnerProgressRequest {
    pub finish_id: Uuid,
    pub claim_token: Uuid,
    pub from_index: usize,
    pub through_index: usize,
    pub engine_state: Value,
    #[serde(default)]
    pub indicator_values: Vec<Value>,
    #[serde(default)]
    pub indicator_markers: Vec<Value>,
    #[serde(default)]
    pub strategy_signals: Vec<Value>,
    #[serde(default)]
    pub execution_intents: Vec<Value>,
    #[serde(default)]
    pub portfolio_snapshots: Vec<Value>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ReplayRunnerProgressRequest {
    pub replay_id: Uuid,
    pub claim_token: Uuid,
    pub from_index: usize,
    pub through_index: usize,
    pub engine_state: Value,
    #[serde(default)]
    pub indicator_values: Vec<Value>,
    #[serde(default)]
    pub indicator_markers: Vec<Value>,
    #[serde(default)]
    pub strategy_signals: Vec<Value>,
    #[serde(default)]
    pub execution_intents: Vec<Value>,
    #[serde(default)]
    pub portfolio_snapshots: Vec<Value>,
}

#[derive(Debug, Deserialize)]
pub struct FinishIdRequest {
    pub finish_id: Uuid,
}

#[derive(Debug)]
struct Snapshot {
    status: BacktestStatus,
    backtest_id: Option<Uuid>,
    revision_id: String,
    symbol: Option<String>,
    candles: Arc<Vec<Candle>>,
    dataset_sha256: Option<String>,
    index: Option<usize>,
    /// Last engine result confirmed by Master. May lag `index` while an operation is pending.
    engine_state: Option<Value>,
    finish_job: Option<FinishJob>,
    replay_job: Option<ReplayJob>,
}

impl Snapshot {
    fn idle() -> Self {
        Self {
            status: BacktestStatus::Idle,
            backtest_id: None,
            revision_id: builtin_revision(),
            symbol: None,
            candles: Arc::new(Vec::new()),
            dataset_sha256: None,
            index: None,
            engine_state: None,
            finish_job: None,
            replay_job: None,
        }
    }

    fn view(&self) -> BacktestView {
        self.view_at(self.index)
    }

    fn view_at(&self, index: Option<usize>) -> BacktestView {
        let size = self.candles.len();
        BacktestView {
            status: self.status,
            backtest_id: self.backtest_id,
            revision_id: self.revision_id.clone(),
            symbol: self.symbol.clone(),
            dataset_sha256: self.dataset_sha256.clone(),
            index,
            size,
            can_prev: index.is_some_and(|index| index > 0),
            can_next: index.map_or(size > 0, |index| index + 1 < size),
            candle: index.and_then(|index| self.candles.get(index).cloned()),
        }
    }
}

#[derive(Serialize)]
pub struct EngineRecoveryState {
    pub status: BacktestView,
    pub engine_state: Option<Value>,
    pub pending_event_id: Option<Uuid>,
    pub pending_op_seq: Option<i64>,
    pub finish_progress: Option<FinishProgress>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MasterUpdate {
    Update {
        sequence: u64,
        playing: bool,
        playback_settings: PlaybackSettings,
        status: BacktestView,
        engine_state: Option<Value>,
        indicator_values: Vec<IndicatorValuePoint>,
        indicator_markers: Vec<Value>,
        strategy_signals: Vec<Value>,
        finish_progress: Option<FinishProgress>,
    },
    PlaybackSettings {
        sequence: u64,
        settings: PlaybackSettings,
    },
}

impl MasterUpdate {
    pub fn sequence(&self) -> u64 {
        match self {
            Self::Update { sequence, .. } | Self::PlaybackSettings { sequence, .. } => *sequence,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct PlaybackSettings {
    pub playing: bool,
    pub speed: u8,
    pub batch_size: usize,
    pub limit_view_updates: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct IndexedCandle {
    pub index: usize,
    pub candle: Candle,
}

#[derive(Clone, Debug, Serialize)]
pub struct IndicatorValuePoint {
    pub name: String,
    pub timeframe: String,
    pub value: Option<f64>,
    #[serde(rename = "completedAtIndex")]
    pub completed_at_index: usize,
}

pub struct AppState {
    snapshot: Mutex<Snapshot>,
    store: StdMutex<RedisStore>,
    operation_completed: Notify,
    update_sequence: AtomicU64,
    updates: broadcast::Sender<MasterUpdate>,
    chart_cache: Mutex<Option<ChartAggregationCache>>,
    playback: Mutex<PlaybackSettings>,
    playback_changed: Notify,
    playback_idle: Notify,
    playback_step_in_flight: AtomicBool,
    playback_is_playing: AtomicBool,
    playback_speed: AtomicU8,
    playback_batch_size: AtomicUsize,
    limit_view_updates: AtomicBool,
    last_view_update: StdMutex<Option<Instant>>,
    runner_leases: StdMutex<RunnerLeases>,
}

#[derive(Default)]
struct RunnerLeases {
    finish: Option<RunnerLease>,
    replay: Option<RunnerLease>,
}

struct RunnerLease {
    token: Uuid,
    expires_at: Instant,
}

impl AppState {
    /// Connects to Redis and restores the active dataset and any pending operation.
    pub fn open() -> Result<Self> {
        let redis_url =
            env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/".to_string());
        let prefix =
            env::var("BACKTEST_REDIS_PREFIX").unwrap_or_else(|_| "backtest:master".to_string());
        Self::open_at(&redis_url, prefix)
    }

    fn open_at(redis_url: &str, prefix: String) -> Result<Self> {
        let mut store = RedisStore::open(redis_url, prefix)?;
        let mut persisted = store.app_state()?;
        let mut snapshot = match persisted.status.as_str() {
            "idle" => Snapshot::idle(),
            "ready" => {
                let symbol = persisted
                    .symbol
                    .clone()
                    .context("ready Redis state has no symbol")?;
                let backtest_id = persisted
                    .backtest_id
                    .as_deref()
                    .map(Uuid::parse_str)
                    .transpose()
                    .context("ready Redis state has an invalid backtest_id")?
                    .unwrap_or_else(Uuid::new_v4);
                let revision_id = validate_revision_id(&persisted.revision_id)?;
                let path = Self::dataset_path(&symbol)?;
                let loaded = dataset::read_dataset(&path)
                    .with_context(|| format!("restoring dataset for {symbol}"))?;
                ensure!(
                    loaded.candles.len() == persisted.dataset_size,
                    "dataset size changed for {symbol}; refusing to restore a stale cursor"
                );
                ensure!(
                    persisted.dataset_sha256.as_deref() == Some(loaded.sha256.as_str()),
                    "dataset contents changed for {symbol}; refusing to restore a stale cursor"
                );
                let index = persisted.cursor_index;
                ensure!(
                    index.is_none_or(|index| index < loaded.candles.len()),
                    "persisted cursor index is outside the dataset"
                );
                if persisted.backtest_id.is_none() {
                    persisted.backtest_id = Some(backtest_id.to_string());
                    let mut pipe = redis::pipe();
                    pipe.atomic();
                    store.queue_app_state(&mut pipe, &persisted);
                    execute_atomic(&mut store, pipe)?;
                }
                Snapshot {
                    status: BacktestStatus::Ready,
                    backtest_id: Some(backtest_id),
                    revision_id,
                    symbol: Some(symbol),
                    candles: Arc::new(loaded.candles),
                    dataset_sha256: Some(loaded.sha256),
                    index,
                    engine_state: persisted
                        .engine_state
                        .as_deref()
                        .map(serde_json::from_str)
                        .transpose()
                        .context("persisted engine state is invalid JSON")?,
                    finish_job: None,
                    replay_job: None,
                }
            }
            status => bail!("unknown persisted backtest status '{status}'"),
        };
        let mut restored_finish_job = persisted
            .finish_job
            .as_deref()
            .map(serde_json::from_str::<FinishJob>)
            .transpose()
            .context("persisted finish job is invalid JSON")?;
        if let Some(job) = restored_finish_job.as_mut() {
            if snapshot.backtest_id != Some(job.backtest_id)
                || snapshot.revision_id != job.revision_id
                || snapshot.dataset_sha256.as_deref() != Some(job.dataset_sha256.as_str())
            {
                restored_finish_job = None;
            } else {
                job.progress.processed_index = snapshot.index;
                if job.progress.status == FinishStatus::Running {
                    job.progress.status = FinishStatus::Queued;
                } else if job.progress.status == FinishStatus::Cancelling {
                    job.progress.status = FinishStatus::Cancelled;
                }
            }
        }
        snapshot.finish_job = restored_finish_job;
        let mut restored_replay_job = persisted
            .replay_job
            .as_deref()
            .map(serde_json::from_str::<ReplayJob>)
            .transpose()
            .context("persisted replay job is invalid JSON")?;
        if let Some(job) = restored_replay_job.as_mut() {
            if snapshot.backtest_id != Some(job.backtest_id)
                || snapshot.revision_id != job.revision_id
                || snapshot.dataset_sha256.as_deref() != Some(job.dataset_sha256.as_str())
            {
                restored_replay_job = None;
            } else if job.progress.status == ReplayStatus::Running {
                job.progress.processed_index = snapshot.index;
                job.progress.status = ReplayStatus::Queued;
            }
        }
        snapshot.replay_job = restored_replay_job;
        let serialized_finish_job = snapshot
            .finish_job
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let serialized_replay_job = snapshot
            .replay_job
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let serialized_finish_progress = snapshot
            .finish_job
            .as_ref()
            .map(|job| serde_json::to_string(&job.progress))
            .transpose()?;
        let finish_request_needs_update = if let Some(job) = snapshot.finish_job.as_ref() {
            store.finish_request(job.idempotency_key)?.as_deref()
                != serialized_finish_progress.as_deref()
        } else {
            false
        };
        if persisted.finish_job != serialized_finish_job
            || persisted.replay_job != serialized_replay_job
            || finish_request_needs_update
        {
            persisted.finish_job = serialized_finish_job;
            persisted.replay_job = serialized_replay_job;
            let mut pipe = redis::pipe();
            pipe.atomic();
            store.queue_app_state(&mut pipe, &persisted);
            if let (Some(job), Some(progress)) = (
                snapshot.finish_job.as_ref(),
                serialized_finish_progress.as_deref(),
            ) {
                store.queue_finish_request(&mut pipe, job.idempotency_key, progress);
            }
            execute_atomic(&mut store, pipe)?;
        }

        // The previous version persisted the cursor but not its engine result. Bootstrap it
        // through the same durable event path, replaying the source prefix when necessary.
        let pending = store.first_outbox()?;
        if pending.is_none() {
            if let (Some(backtest_id), Some(engine_state)) =
                (snapshot.backtest_id, snapshot.engine_state.as_ref())
                && engine_state_index(engine_state) == Some(snapshot.index)
            {
                let mut pipe = redis::pipe();
                pipe.atomic();
                store.queue_truncate_backtest_after(&mut pipe, backtest_id, snapshot.index)?;
                execute_atomic(&mut store, pipe)?;
            }
        }
        let pending_request_id = if let Some(row) = pending.as_ref() {
            let request_id = match row.request_id.as_deref() {
                Some(request_id) => Some(request_id.to_string()),
                None => store
                    .request_for_event(&row.event_id)?
                    .map(|id| id.to_string()),
            };
            request_id
                .as_deref()
                .map(Uuid::parse_str)
                .transpose()
                .context("pending cursor request contains an invalid request_id")?
        } else {
            None
        };
        if matches!(snapshot.status, BacktestStatus::Ready) && snapshot.engine_state.is_none() {
            let (operation, base_state) = recovery_cursor_operation(&mut store, &snapshot)?;
            replace_pending_cursor_event(
                &mut store,
                &snapshot.view(),
                operation,
                base_state,
                pending_request_id,
            )?;
        } else if let Some(row) = pending {
            // Validate that an existing pending operation is from the current protocol. If it
            // is legacy data, replace it with a replay from Master-owned candles and state.
            let is_current = serde_json::from_slice::<CursorEvent>(&row.payload)
                .is_ok_and(|event| event.event_id.to_string() == row.event_id);
            if !is_current {
                let (operation, base_state) = recovery_cursor_operation(&mut store, &snapshot)?;
                replace_pending_cursor_event(
                    &mut store,
                    &snapshot.view(),
                    operation,
                    base_state,
                    pending_request_id,
                )?;
            }
        }

        let (updates, _) = broadcast::channel(128);
        Ok(Self {
            snapshot: Mutex::new(snapshot),
            store: StdMutex::new(store),
            operation_completed: Notify::new(),
            update_sequence: AtomicU64::new(0),
            updates,
            chart_cache: Mutex::new(None),
            playback: Mutex::new(PlaybackSettings {
                playing: false,
                speed: 1,
                batch_size: DEFAULT_ADVANCE_BATCH_SIZE,
                limit_view_updates: true,
            }),
            playback_changed: Notify::new(),
            playback_idle: Notify::new(),
            playback_step_in_flight: AtomicBool::new(false),
            playback_is_playing: AtomicBool::new(false),
            playback_speed: AtomicU8::new(1),
            playback_batch_size: AtomicUsize::new(DEFAULT_ADVANCE_BATCH_SIZE),
            limit_view_updates: AtomicBool::new(true),
            last_view_update: StdMutex::new(None),
            runner_leases: StdMutex::new(RunnerLeases::default()),
        })
    }

    /// Resolves a symbol only inside the configured dataset directory.
    pub fn dataset_path(symbol: &str) -> Result<PathBuf> {
        ensure!(
            !symbol.is_empty()
                && symbol.len() <= 32
                && symbol.bytes().all(|byte| byte.is_ascii_alphanumeric()),
            "symbol must contain 1-32 ASCII letters or digits"
        );
        Ok(Self::dataset_directory().join(format!("{symbol}-1m.parquet")))
    }

    pub fn available_datasets() -> Result<Vec<String>> {
        let dataset_dir = Self::dataset_directory();
        let entries = match fs::read_dir(&dataset_dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Vec::new());
            }
            Err(error) => {
                return Err(error).with_context(|| format!("reading {}", dataset_dir.display()));
            }
        };

        let mut symbols = Vec::new();
        for entry in entries {
            let entry = entry.with_context(|| format!("reading {}", dataset_dir.display()))?;
            let Some(file_name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let Some(symbol) = file_name.strip_suffix("-1m.parquet") else {
                continue;
            };
            if symbol.is_empty()
                || symbol.len() > 32
                || !symbol.bytes().all(|byte| byte.is_ascii_alphanumeric())
                || symbol != symbol.to_ascii_uppercase()
                || !entry.path().is_file()
            {
                continue;
            }
            symbols.push(symbol.to_owned());
        }

        symbols.sort_unstable();
        symbols.dedup();
        Ok(symbols)
    }

    fn dataset_directory() -> PathBuf {
        env::var_os("BACKTEST_DATASET_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("src")
                    .join("dataset")
            })
    }

    /// Activates a dataset and waits until Engine has persisted its initial state in Master.
    #[cfg(test)]
    pub async fn activate(
        &self,
        request_id: Uuid,
        symbol: String,
        loaded: dataset::LoadedDataset,
    ) -> Result<BacktestView> {
        self.activate_revision(request_id, symbol, loaded, builtin_revision())
            .await
    }

    pub async fn activate_revision(
        &self,
        request_id: Uuid,
        symbol: String,
        loaded: dataset::LoadedDataset,
        revision_id: String,
    ) -> Result<BacktestView> {
        self.activate_revision_inner(request_id, symbol, Some(loaded), revision_id, None, None)
            .await?
            .context("dataset activation unexpectedly used the in-memory fast path")
    }

    /// Reuses the active dataset when only its revision changes.
    pub async fn activate_revision_from_memory(
        &self,
        request_id: Uuid,
        symbol: String,
        revision_id: String,
    ) -> Result<Option<BacktestView>> {
        self.activate_revision_inner(request_id, symbol, None, revision_id, None, None)
            .await
    }

    /// Reactivates a prior revision only if the expected revision is still active.
    pub async fn undo_revision(
        &self,
        request_id: Uuid,
        expected_backtest_id: Uuid,
        expected_revision_id: &str,
        target_revision_id: &str,
    ) -> Result<BacktestView> {
        let expected_revision_id = validate_revision_id(expected_revision_id)?;
        let target_revision_id = validate_revision_id(target_revision_id)?;
        ensure!(
            expected_revision_id != target_revision_id,
            "there is no revision change to undo"
        );

        let symbol = {
            let snapshot = self.snapshot.lock().await;
            ensure!(
                matches!(snapshot.status, BacktestStatus::Ready),
                "there is no active backtest to undo"
            );
            snapshot
                .symbol
                .clone()
                .context("active backtest has no symbol")?
        };

        if let Some(view) = self
            .activation_result_for_revision(request_id, &symbol, &target_revision_id)
            .await?
        {
            return Ok(view);
        }

        self.activate_revision_inner(
            request_id,
            symbol,
            None,
            target_revision_id,
            Some(expected_backtest_id),
            Some(&expected_revision_id),
        )
        .await?
        .context("undo unexpectedly required loading a different dataset")
    }

    async fn activate_revision_inner(
        &self,
        request_id: Uuid,
        symbol: String,
        loaded: Option<dataset::LoadedDataset>,
        revision_id: String,
        expected_current_backtest_id: Option<Uuid>,
        expected_current_revision_id: Option<&str>,
    ) -> Result<Option<BacktestView>> {
        let revision_id = validate_revision_id(&revision_id)?;
        let operation = activation_operation(&symbol, &revision_id);
        {
            let mut current = self.snapshot.lock().await;
            ensure!(
                !current
                    .finish_job
                    .as_ref()
                    .is_some_and(|job| job.progress.status.is_active()),
                "cannot replace the backtest while Finish is running"
            );
            ensure!(
                !current
                    .replay_job
                    .as_ref()
                    .is_some_and(|job| job.progress.status.is_active()),
                "cannot replace the backtest while cursor replay is running"
            );
            if self.cursor_request(request_id, &operation)?.is_none() {
                if let Some(expected_backtest_id) = expected_current_backtest_id {
                    ensure!(
                        current.backtest_id == Some(expected_backtest_id),
                        "active backtest changed before undo"
                    );
                }
                if let Some(expected_revision_id) = expected_current_revision_id {
                    ensure!(
                        current.revision_id == expected_revision_id,
                        "active revision changed before undo"
                    );
                }
                self.ensure_no_pending_operation()?;
                let (candles, dataset_sha256) = match loaded {
                    Some(loaded) => {
                        ensure!(!loaded.candles.is_empty(), "dataset contains no candles");
                        (Arc::new(loaded.candles), loaded.sha256)
                    }
                    None => {
                        if !matches!(current.status, BacktestStatus::Ready)
                            || current.symbol.as_deref() != Some(symbol.as_str())
                        {
                            return Ok(None);
                        }
                        ensure!(!current.candles.is_empty(), "dataset contains no candles");
                        (
                            Arc::clone(&current.candles),
                            current
                                .dataset_sha256
                                .clone()
                                .context("active dataset has no SHA-256")?,
                        )
                    }
                };
                let next = Snapshot {
                    status: BacktestStatus::Ready,
                    backtest_id: Some(Uuid::new_v4()),
                    revision_id,
                    symbol: Some(symbol),
                    candles,
                    dataset_sha256: Some(dataset_sha256),
                    index: None,
                    engine_state: None,
                    finish_job: None,
                    replay_job: None,
                };
                let view = next.view();
                self.persist_activation(&next, &view, request_id, &operation)?;
                *current = next;
                *self.chart_cache.lock().await = None;
            }
        }

        self.wait_for_cursor_request(request_id, &operation)
            .await
            .map(Some)
    }

    /// Returns the original result for a retried activation before its dataset is loaded again.
    pub async fn activation_result_for_revision(
        &self,
        request_id: Uuid,
        symbol: &str,
        revision_id: &str,
    ) -> Result<Option<BacktestView>> {
        let revision_id = validate_revision_id(revision_id)?;
        let operation = activation_operation(symbol, &revision_id);
        let exists = {
            let _snapshot = self.snapshot.lock().await;
            self.cursor_request(request_id, &operation)?.is_some()
        };
        if exists {
            self.wait_for_cursor_request(request_id, &operation)
                .await
                .map(Some)
        } else {
            Ok(None)
        }
    }

    pub async fn navigate_next(&self, request_id: Uuid) -> Result<BacktestView> {
        self.navigate(true, request_id).await
    }

    pub async fn navigate_prev(&self, request_id: Uuid) -> Result<BacktestView> {
        self.navigate(false, request_id).await
    }

    pub async fn playback_settings(&self) -> PlaybackSettings {
        self.playback.lock().await.clone()
    }

    pub async fn set_playing(&self, playing: bool) -> Result<PlaybackSettings> {
        if playing {
            let snapshot = self.snapshot.lock().await;
            ensure!(
                !snapshot
                    .finish_job
                    .as_ref()
                    .is_some_and(|job| job.progress.status.is_active()),
                "playback cannot start while Finish is running"
            );
            ensure!(
                snapshot.view().can_next,
                "playback requires a backtest with a next candle"
            );
        }

        let (settings, changed) = {
            let mut settings = self.playback.lock().await;
            let changed = settings.playing != playing;
            if changed {
                settings.playing = playing;
                self.playback_is_playing.store(playing, Ordering::Release);
                self.playback_changed.notify_one();
            }
            (settings.clone(), changed)
        };
        if changed {
            self.publish_playback_settings(settings.clone());
        }
        Ok(settings)
    }

    pub async fn set_playback_speed(&self, speed: u8) -> Result<PlaybackSettings> {
        ensure!(
            (1..=100).contains(&speed),
            "playback speed must be between 1 and 100"
        );
        let (settings, changed) = {
            let mut settings = self.playback.lock().await;
            let changed = settings.speed != speed;
            if changed {
                settings.speed = speed;
                self.playback_speed.store(speed, Ordering::Release);
                self.playback_changed.notify_one();
            }
            (settings.clone(), changed)
        };
        if changed {
            self.publish_playback_settings(settings.clone());
        }
        Ok(settings)
    }

    pub async fn set_playback_batch_size(&self, batch_size: usize) -> Result<PlaybackSettings> {
        ensure!(
            (MIN_ADVANCE_BATCH_SIZE..=MAX_FINISH_BATCH_SIZE).contains(&batch_size),
            "batch size must be between {MIN_ADVANCE_BATCH_SIZE} and {MAX_FINISH_BATCH_SIZE}"
        );
        let (settings, changed) = {
            let mut settings = self.playback.lock().await;
            let changed = settings.batch_size != batch_size;
            if changed {
                settings.batch_size = batch_size;
                self.playback_batch_size
                    .store(batch_size, Ordering::Release);
            }
            (settings.clone(), changed)
        };
        if changed {
            self.publish_playback_settings(settings.clone());
        }
        Ok(settings)
    }

    pub async fn set_view_update_limit(&self, enabled: bool) -> PlaybackSettings {
        let (settings, changed) = {
            let mut settings = self.playback.lock().await;
            let changed = settings.limit_view_updates != enabled;
            if changed {
                settings.limit_view_updates = enabled;
                self.limit_view_updates.store(enabled, Ordering::Release);
            }
            (settings.clone(), changed)
        };
        if changed {
            self.publish_playback_settings(settings.clone());
        }
        settings
    }

    pub async fn wait_for_playback_idle(&self) {
        loop {
            let notified = self.playback_idle.notified();
            if !self.playback_step_in_flight.load(Ordering::Acquire) {
                return;
            }
            notified.await;
        }
    }

    pub async fn run_playback(self: Arc<Self>) {
        loop {
            let settings = self.playback_settings().await;
            if !settings.playing {
                self.playback_changed.notified().await;
                continue;
            }

            self.playback_step_in_flight.store(true, Ordering::Release);
            if !self.playback_settings().await.playing {
                self.finish_playback_step();
                continue;
            }

            let previous_index = self.view().await.index;
            let step_started = Instant::now();
            let result = self.navigate_next(Uuid::new_v4()).await;
            self.finish_playback_step();

            let advanced_bars = match result {
                Ok(view) if view.can_next => Some(index_distance(previous_index, view.index)),
                Ok(_) => {
                    let _ = self.set_playing(false).await;
                    None
                }
                Err(error) => {
                    eprintln!("Master playback stopped after an advance failed: {error:#}");
                    let _ = self.set_playing(false).await;
                    None
                }
            };

            let settings = self.playback_settings().await;
            if !settings.playing || advanced_bars.is_none() {
                self.publish_current_update().await;
                continue;
            }

            let delay = playback_delay(settings.speed).saturating_sub(step_started.elapsed());
            if !delay.is_zero() {
                tokio::select! {
                    _ = tokio::time::sleep(delay) => {}
                    _ = self.playback_changed.notified() => {}
                }
            }

            if !self.playback_settings().await.playing {
                self.publish_current_update().await;
            }
        }
    }

    fn finish_playback_step(&self) {
        self.playback_step_in_flight.store(false, Ordering::Release);
        self.playback_idle.notify_one();
    }

    pub async fn view(&self) -> BacktestView {
        self.snapshot.lock().await.view()
    }

    pub async fn start_finish(&self, idempotency_key: Uuid) -> Result<FinishProgress> {
        if let Some(progress) = self.finish_request_progress(idempotency_key)? {
            return Ok(progress);
        }

        self.set_playing(false).await?;
        self.wait_for_playback_idle().await;

        let mut snapshot = self.snapshot.lock().await;
        if let Some(progress) = self.finish_request_progress(idempotency_key)? {
            return Ok(progress);
        }
        if let Some(job) = snapshot.finish_job.as_ref() {
            if job.idempotency_key == idempotency_key {
                let progress = job.progress.clone();
                self.persist_finish_job(&snapshot)?;
                return Ok(progress);
            }
            ensure!(
                !job.progress.status.is_active(),
                "a finish job is already running"
            );
        }
        ensure!(
            !snapshot
                .replay_job
                .as_ref()
                .is_some_and(|job| job.progress.status.is_active()),
            "cannot start Finish while cursor replay is running"
        );
        ensure!(
            matches!(snapshot.status, BacktestStatus::Ready),
            "no backtest is loaded"
        );
        ensure!(snapshot.view().can_next, "backtest is already at the end");
        self.ensure_no_pending_operation()?;
        let backtest_id = snapshot
            .backtest_id
            .context("ready backtest has no backtest_id")?;
        let revision_id = snapshot.revision_id.clone();
        let symbol = snapshot
            .symbol
            .clone()
            .context("ready backtest has no symbol")?;
        let dataset_sha256 = snapshot
            .dataset_sha256
            .clone()
            .context("ready backtest has no dataset hash")?;
        ensure!(
            snapshot.engine_state.is_some(),
            "engine state is not ready for Finish"
        );
        let start_index = snapshot.index.map_or(0, |index| index + 1);
        let finish_job = FinishJob {
            progress: FinishProgress {
                finish_id: Uuid::new_v4(),
                status: FinishStatus::Queued,
                start_index,
                processed_index: snapshot.index,
                total: snapshot.candles.len(),
                error: None,
            },
            idempotency_key,
            backtest_id,
            revision_id,
            symbol,
            dataset_sha256,
        };
        {
            let mut store = self.store_lock()?;
            let mut persisted = store.app_state()?;
            ensure!(
                persisted.backtest_id == Some(backtest_id.to_string())
                    && persisted.cursor_index == snapshot.index,
                "persisted backtest changed before Finish started"
            );
            persisted.finish_job = Some(serde_json::to_string(&finish_job)?);
            let serialized_progress = serde_json::to_string(&finish_job.progress)?;
            let mut pipe = redis::pipe();
            pipe.atomic();
            store.queue_app_state(&mut pipe, &persisted);
            store.queue_finish_request(&mut pipe, finish_job.idempotency_key, &serialized_progress);
            execute_atomic(&mut store, pipe)?;
        }
        snapshot.finish_job = Some(finish_job.clone());
        drop(snapshot);
        self.publish_current_update().await;
        Ok(finish_job.progress)
    }

    pub async fn cancel_finish(&self, finish_id: Uuid) -> Result<FinishProgress> {
        let mut snapshot = self.snapshot.lock().await;
        let job = snapshot
            .finish_job
            .as_mut()
            .context("there is no Finish job to cancel")?;
        ensure!(
            job.progress.finish_id == finish_id,
            "Finish job id does not match the active job"
        );
        match job.progress.status {
            FinishStatus::Queued => job.progress.status = FinishStatus::Cancelled,
            FinishStatus::Running => job.progress.status = FinishStatus::Cancelling,
            FinishStatus::Cancelling | FinishStatus::Cancelled => {}
            FinishStatus::Completed => bail!("Finish has already completed"),
            FinishStatus::Failed => bail!("Finish has already failed"),
        }
        let progress = job.progress.clone();
        self.persist_finish_job(&snapshot)?;
        if progress.status == FinishStatus::Cancelled {
            self.clear_finish_runner_lease()?;
        }
        drop(snapshot);
        self.publish_current_update().await;
        Ok(progress)
    }

    pub async fn claim_finish_job(&self) -> Result<Option<RunnerJob>> {
        let mut snapshot = self.snapshot.lock().await;
        let Some(job) = snapshot.finish_job.as_ref() else {
            return Ok(None);
        };
        if job.progress.status == FinishStatus::Cancelling {
            if self.finish_runner_lease_is_active()? {
                return Ok(None);
            }
            snapshot
                .finish_job
                .as_mut()
                .expect("Finish job was checked above")
                .progress
                .status = FinishStatus::Cancelled;
            self.persist_finish_job(&snapshot)?;
            drop(snapshot);
            self.publish_current_update().await;
            return Ok(None);
        }
        if !matches!(
            job.progress.status,
            FinishStatus::Queued | FinishStatus::Running
        ) {
            return Ok(None);
        }
        let engine_state = snapshot
            .engine_state
            .clone()
            .context("engine state is not ready for Runner")?;
        let Some(claim_token) = self.acquire_finish_runner_lease()? else {
            return Ok(None);
        };
        if job.progress.status == FinishStatus::Queued {
            snapshot
                .finish_job
                .as_mut()
                .expect("Finish job was checked above")
                .progress
                .status = FinishStatus::Running;
            if let Err(error) = self.persist_finish_job(&snapshot) {
                self.release_finish_runner_lease(claim_token)?;
                return Err(error);
            }
        }
        let job = snapshot
            .finish_job
            .as_ref()
            .expect("Finish job was checked above");
        Ok(Some(RunnerJob {
            finish_id: job.progress.finish_id,
            claim_token,
            backtest_id: job.backtest_id,
            revision_id: job.revision_id.clone(),
            symbol: job.symbol.clone(),
            dataset_sha256: job.dataset_sha256.clone(),
            size: snapshot.candles.len(),
            cursor_index: snapshot.index,
            engine_state,
        }))
    }

    pub async fn heartbeat_finish_runner(&self, finish_id: Uuid, claim_token: Uuid) -> Result<()> {
        let snapshot = self.snapshot.lock().await;
        let job = snapshot
            .finish_job
            .as_ref()
            .context("there is no active Finish job")?;
        ensure!(
            job.progress.finish_id == finish_id
                && matches!(
                    job.progress.status,
                    FinishStatus::Running | FinishStatus::Cancelling
                ),
            "Finish Runner claim does not match an active job"
        );
        self.renew_finish_runner_lease(claim_token)
    }

    pub async fn apply_runner_progress(&self, request: RunnerProgressRequest) -> Result<bool> {
        let mut snapshot = self.snapshot.lock().await;
        let job = snapshot
            .finish_job
            .as_ref()
            .context("there is no active Finish job")?;
        ensure!(
            job.progress.finish_id == request.finish_id,
            "Runner progress belongs to a different Finish job"
        );
        if job.progress.status == FinishStatus::Completed
            && snapshot
                .index
                .is_some_and(|index| request.through_index <= index)
        {
            let backtest_id = snapshot
                .backtest_id
                .context("active backtest has no backtest_id")?;
            let saved = self
                .store_lock()?
                .engine_snapshot(backtest_id, request.through_index)?;
            if saved.as_ref() == Some(&request.engine_state) {
                return Ok(false);
            }
        }
        self.renew_finish_runner_lease(request.claim_token)?;
        if job.progress.status != FinishStatus::Running {
            if job.progress.status == FinishStatus::Cancelling {
                snapshot
                    .finish_job
                    .as_mut()
                    .expect("Finish job was checked above")
                    .progress
                    .status = FinishStatus::Cancelled;
                self.persist_finish_job(&snapshot)?;
                self.release_finish_runner_lease(request.claim_token)?;
                drop(snapshot);
                self.publish_current_update().await;
            }
            return Ok(false);
        }

        let job_backtest_id = job.backtest_id;
        let job_revision_id = job.revision_id.clone();
        let job_dataset_sha256 = job.dataset_sha256.clone();
        let backtest_id = snapshot
            .backtest_id
            .context("active backtest has no backtest_id")?;
        let dataset_size = snapshot.candles.len();
        let current_index = snapshot.index;
        let dataset_sha256 = snapshot
            .dataset_sha256
            .clone()
            .context("active backtest has no dataset hash")?;
        ensure!(
            job_backtest_id == backtest_id && job_dataset_sha256 == dataset_sha256,
            "Finish job identity differs from the active backtest"
        );
        if current_index.is_some_and(|index| request.through_index <= index) {
            let saved = self
                .store_lock()?
                .engine_snapshot(backtest_id, request.through_index)?;
            if saved.as_ref() == Some(&request.engine_state) {
                return Ok(true);
            }
        }
        let expected_from = snapshot.index.map_or(0, |index| index + 1);
        ensure!(
            request.from_index == expected_from
                && request.through_index >= request.from_index
                && request.through_index < dataset_size,
            "Runner progress is not contiguous with the confirmed cursor"
        );
        let engine_state = &request.engine_state;
        ensure_supported_engine_state_version(engine_state)?;
        ensure!(
            engine_state.get("backtest_id").and_then(Value::as_str)
                == Some(backtest_id.to_string().as_str())
                && engine_state.get("revision_id").and_then(Value::as_str)
                    == Some(job_revision_id.as_str())
                && engine_state.get("dataset_sha256").and_then(Value::as_str)
                    == Some(dataset_sha256.as_str())
                && engine_state_index(engine_state) == Some(Some(request.through_index))
                && engine_state
                    .get("config_hash")
                    .and_then(Value::as_str)
                    .is_some_and(|hash| !hash.is_empty())
                && engine_state.get("aggregator").is_some_and(Value::is_object)
                && engine_state.get("indicator").is_some_and(Value::is_object)
                && engine_state.get("executor").is_some_and(Value::is_object),
            "Runner engine_state does not match the active backtest"
        );

        ensure!(
            request.indicator_values.len() <= PROCESSING_CHUNK_INDICATOR_LIMIT,
            "Runner chunk contains too many indicator values"
        );
        ensure!(
            request.indicator_markers.len() <= PROCESSING_CHUNK_MARKER_LIMIT,
            "Runner chunk contains too many indicator markers"
        );
        ensure!(
            request.strategy_signals.len() <= PROCESSING_CHUNK_SIGNAL_LIMIT,
            "Runner chunk contains too many strategy signals"
        );
        ensure!(
            request.execution_intents.len() <= PROCESSING_CHUNK_EXECUTION_LIMIT,
            "Runner chunk contains too many execution intents"
        );
        let mut indicator_records = Vec::with_capacity(request.indicator_values.len());
        for value in &request.indicator_values {
            let name = value
                .get("name")
                .and_then(Value::as_str)
                .context("indicator output is missing its name")?;
            let timeframe = value
                .get("timeframe")
                .and_then(Value::as_str)
                .context("indicator output is missing its timeframe")?;
            let completed_at_index = value
                .get("completedAtIndex")
                .and_then(Value::as_u64)
                .context("indicator output has an invalid completedAtIndex")?;
            ensure!(
                !name.trim().is_empty() && name.len() <= 128,
                "indicator output name is empty or too long"
            );
            ensure!(timeframe.len() <= 32, "indicator timeframe is too long");
            let completed_at_index = usize::try_from(completed_at_index)?;
            ensure!(
                (request.from_index..=request.through_index).contains(&completed_at_index),
                "indicator output points outside the current Runner chunk"
            );
            let value = match value.get("value") {
                Some(Value::Null) => None,
                Some(number) => {
                    let number = number
                        .as_f64()
                        .context("indicator output value must be numeric or null")?;
                    ensure!(number.is_finite(), "indicator output value is not finite");
                    Some(number)
                }
                None => bail!("indicator output is missing its value"),
            };
            indicator_records.push(IndicatorRecord {
                name: name.to_string(),
                timeframe: timeframe.to_string(),
                value,
                completed_at_index,
            });
        }
        let indicator_markers = parse_indicator_marker_records(
            &request.indicator_markers,
            Some(request.from_index),
            request.through_index,
        )?;

        let mut signal_records = Vec::with_capacity(request.strategy_signals.len());
        for signal in &request.strategy_signals {
            let signal_id = signal
                .get("id")
                .and_then(Value::as_str)
                .context("strategy signal is missing its id")?;
            let strategy = signal
                .get("strategy")
                .and_then(Value::as_str)
                .context("strategy signal is missing its strategy name")?;
            let action = signal
                .get("action")
                .and_then(Value::as_str)
                .context("strategy signal is missing its action")?;
            let timeframe = signal
                .get("timeframe")
                .and_then(Value::as_str)
                .context("strategy signal is missing its timeframe")?;
            let completed_at_index = signal
                .get("completedAtIndex")
                .and_then(Value::as_u64)
                .context("strategy signal has an invalid completedAtIndex")?;
            ensure!(
                !signal_id.trim().is_empty() && signal_id.len() <= 256,
                "strategy signal id is empty or too long"
            );
            ensure!(
                !strategy.trim().is_empty() && strategy.len() <= 128,
                "strategy signal name is empty or too long"
            );
            ensure!(
                !timeframe.trim().is_empty() && timeframe.len() <= 32,
                "strategy signal timeframe is empty or too long"
            );
            ensure!(
                action == "buy" || action == "sell",
                "strategy signal action must be buy or sell"
            );
            let completed_at_index = usize::try_from(completed_at_index)?;
            ensure!(
                completed_at_index <= request.through_index,
                "strategy signal points beyond the current Runner chunk"
            );
            for field in ["fastValue", "slowValue"] {
                let number = signal
                    .get(field)
                    .and_then(Value::as_f64)
                    .with_context(|| format!("strategy signal has an invalid {field}"))?;
                ensure!(number.is_finite(), "strategy signal {field} is not finite");
            }
            signal_records.push(SignalRecord {
                id: signal_id.to_string(),
                completed_at_index,
                payload: signal.clone(),
            });
        }
        let execution_records = parse_execution_records(
            &request.execution_intents,
            Some(request.from_index),
            request.through_index,
        )?;
        let portfolio_snapshots = parse_portfolio_snapshot_records(
            &request.portfolio_snapshots,
            Some(request.from_index),
            request.through_index,
        )?;

        let mut next_job = snapshot
            .finish_job
            .clone()
            .expect("Finish job was checked above");
        next_job.progress.processed_index = Some(request.through_index);
        let completed = request.through_index + 1 == dataset_size;
        if completed {
            next_job.progress.status = FinishStatus::Completed;
        }
        let serialized_job = serde_json::to_string(&next_job)?;
        {
            let mut store = self.store_lock()?;
            let mut persisted = store.app_state()?;
            ensure!(
                persisted.backtest_id == Some(backtest_id.to_string())
                    && persisted.cursor_index == current_index
                    && persisted.dataset_sha256.as_deref() == Some(dataset_sha256.as_str()),
                "Master state changed while Runner was processing"
            );
            persisted.cursor_index = Some(request.through_index);
            persisted.engine_state = Some(serde_json::to_string(engine_state)?);
            persisted.finish_job = Some(serialized_job);
            let mut pipe = redis::pipe();
            pipe.atomic();
            store.queue_truncate_backtest_after(
                &mut pipe,
                backtest_id,
                Some(request.through_index),
            )?;
            for record in &indicator_records {
                store.queue_indicator_value(&mut pipe, backtest_id, record)?;
            }
            for record in &indicator_markers {
                store.queue_indicator_marker(&mut pipe, backtest_id, record)?;
            }
            for record in &signal_records {
                store.queue_strategy_signal(&mut pipe, backtest_id, record)?;
            }
            for record in &execution_records {
                store.queue_execution_intent(&mut pipe, backtest_id, record)?;
            }
            store.queue_engine_snapshot(
                &mut pipe,
                backtest_id,
                i64::try_from(request.through_index)?,
                engine_state,
            )?;
            for (index, portfolio) in &portfolio_snapshots {
                store.queue_portfolio_snapshot(
                    &mut pipe,
                    backtest_id,
                    i64::try_from(*index)?,
                    portfolio,
                )?;
            }
            if let Some(portfolio) = engine_state.pointer("/executor/portfolio") {
                store.queue_portfolio_snapshot(
                    &mut pipe,
                    backtest_id,
                    i64::try_from(request.through_index)?,
                    portfolio,
                )?;
            }
            store.queue_app_state(&mut pipe, &persisted);
            let serialized_progress = serde_json::to_string(&next_job.progress)?;
            store.queue_finish_request(&mut pipe, next_job.idempotency_key, &serialized_progress);
            execute_atomic(&mut store, pipe)?;
        }

        snapshot.index = Some(request.through_index);
        snapshot.engine_state = Some(engine_state.clone());
        snapshot.finish_job = Some(next_job);
        if completed {
            self.release_finish_runner_lease(request.claim_token)?;
        }
        drop(snapshot);
        self.publish_current_update().await;
        Ok(!completed)
    }

    pub async fn fail_finish(
        &self,
        finish_id: Uuid,
        claim_token: Uuid,
        error: String,
    ) -> Result<()> {
        let mut snapshot = self.snapshot.lock().await;
        let Some(job) = snapshot.finish_job.as_mut() else {
            return Ok(());
        };
        if job.progress.finish_id != finish_id || !job.progress.status.is_active() {
            return Ok(());
        }
        self.renew_finish_runner_lease(claim_token)?;
        job.progress.status = FinishStatus::Failed;
        job.progress.error = Some(error.chars().take(1_000).collect());
        self.persist_finish_job(&snapshot)?;
        self.release_finish_runner_lease(claim_token)?;
        drop(snapshot);
        self.publish_current_update().await;
        Ok(())
    }

    pub async fn complete_finish(
        &self,
        finish_id: Uuid,
        claim_token: Uuid,
    ) -> Result<FinishProgress> {
        let mut snapshot = self.snapshot.lock().await;
        let mut job = snapshot
            .finish_job
            .clone()
            .context("there is no Finish job to complete")?;
        ensure!(
            job.progress.finish_id == finish_id,
            "Finish job id does not match the active job"
        );
        if job.progress.status == FinishStatus::Completed {
            return Ok(job.progress);
        }
        self.renew_finish_runner_lease(claim_token)?;
        ensure!(
            job.progress.status == FinishStatus::Running,
            "Finish job is not running"
        );
        ensure!(
            snapshot.index == snapshot.candles.len().checked_sub(1),
            "Runner cannot complete before processing the entire dataset"
        );
        job.progress.status = FinishStatus::Completed;
        job.progress.processed_index = snapshot.index;
        {
            let mut store = self.store_lock()?;
            let mut persisted = store.app_state()?;
            persisted.finish_job = Some(serde_json::to_string(&job)?);
            let mut pipe = redis::pipe();
            pipe.atomic();
            store.queue_app_state(&mut pipe, &persisted);
            let serialized_progress = serde_json::to_string(&job.progress)?;
            store.queue_finish_request(&mut pipe, job.idempotency_key, &serialized_progress);
            execute_atomic(&mut store, pipe)?;
        }
        snapshot.finish_job = Some(job.clone());
        self.release_finish_runner_lease(claim_token)?;
        drop(snapshot);
        self.publish_current_update().await;
        Ok(job.progress)
    }

    pub async fn start_replay_to(
        &self,
        idempotency_key: Uuid,
        target_index: usize,
    ) -> Result<ReplayProgress> {
        {
            let snapshot = self.snapshot.lock().await;
            if let Some(job) = snapshot.replay_job.as_ref()
                && job.idempotency_key == idempotency_key
            {
                ensure!(
                    job.progress.target_index == target_index,
                    "idempotency key was reused with a different replay target"
                );
                return Ok(job.progress.clone());
            }
        }

        self.set_playing(false).await?;
        self.wait_for_playback_idle().await;

        let mut snapshot = self.snapshot.lock().await;
        if let Some(job) = snapshot.replay_job.as_ref()
            && job.idempotency_key == idempotency_key
        {
            ensure!(
                job.progress.target_index == target_index,
                "idempotency key was reused with a different replay target"
            );
            return Ok(job.progress.clone());
        }
        ensure!(
            !snapshot
                .finish_job
                .as_ref()
                .is_some_and(|job| job.progress.status.is_active()),
            "cannot replay while Finish is running"
        );
        ensure!(
            !snapshot
                .replay_job
                .as_ref()
                .is_some_and(|job| job.progress.status.is_active()),
            "another cursor replay is already running"
        );
        ensure!(
            matches!(snapshot.status, BacktestStatus::Ready),
            "no backtest is loaded"
        );
        ensure!(
            target_index < snapshot.candles.len(),
            "replay target is outside the dataset"
        );
        ensure!(
            snapshot.index.is_none_or(|index| index <= target_index),
            "replay target is behind the confirmed cursor"
        );
        self.ensure_no_pending_operation()?;
        let backtest_id = snapshot
            .backtest_id
            .context("ready backtest has no backtest_id")?;
        let revision_id = snapshot.revision_id.clone();
        let symbol = snapshot
            .symbol
            .clone()
            .context("ready backtest has no symbol")?;
        let dataset_sha256 = snapshot
            .dataset_sha256
            .clone()
            .context("ready backtest has no dataset hash")?;
        ensure!(
            snapshot.engine_state.is_some(),
            "engine state is not ready for cursor replay"
        );
        let already_at_target = snapshot.index == Some(target_index);
        let mut job = ReplayJob {
            progress: ReplayProgress {
                replay_id: Uuid::new_v4(),
                status: if already_at_target {
                    ReplayStatus::Completed
                } else {
                    ReplayStatus::Queued
                },
                target_index,
                processed_index: snapshot.index,
                error: None,
            },
            idempotency_key,
            backtest_id,
            revision_id,
            symbol,
            dataset_sha256,
        };
        if already_at_target {
            job.progress.processed_index = Some(target_index);
        }
        snapshot.replay_job = Some(job.clone());
        self.persist_replay_job(&snapshot)?;
        drop(snapshot);
        if !already_at_target {
            self.publish_current_update().await;
        }
        Ok(job.progress)
    }

    pub async fn replay_progress(&self, replay_id: Uuid) -> Result<ReplayProgress> {
        let snapshot = self.snapshot.lock().await;
        let job = snapshot
            .replay_job
            .as_ref()
            .context("there is no cursor replay job")?;
        ensure!(
            job.progress.replay_id == replay_id,
            "cursor replay id does not match the active job"
        );
        Ok(job.progress.clone())
    }

    pub async fn cancel_replay(&self, replay_id: Uuid) -> Result<ReplayProgress> {
        let mut snapshot = self.snapshot.lock().await;
        let (progress, changed) = {
            let job = snapshot
                .replay_job
                .as_mut()
                .context("there is no cursor replay job")?;
            ensure!(
                job.progress.replay_id == replay_id,
                "cursor replay id does not match the active job"
            );
            let changed = job.progress.status.is_active();
            if changed {
                job.progress.status = ReplayStatus::Cancelled;
                job.progress.error = Some("Cursor replay cancelled by client".to_string());
            }
            (job.progress.clone(), changed)
        };
        if changed {
            self.persist_replay_job(&snapshot)?;
            self.clear_replay_runner_lease()?;
            drop(snapshot);
            self.publish_current_update().await;
        }
        Ok(progress)
    }

    pub async fn claim_replay_job(&self) -> Result<Option<ReplayRunnerJob>> {
        let mut snapshot = self.snapshot.lock().await;
        let Some(mut job) = snapshot.replay_job.clone() else {
            return Ok(None);
        };
        if !matches!(
            job.progress.status,
            ReplayStatus::Queued | ReplayStatus::Running
        ) {
            return Ok(None);
        }
        ensure!(
            snapshot.backtest_id == Some(job.backtest_id)
                && snapshot.revision_id == job.revision_id
                && snapshot.dataset_sha256.as_deref() == Some(job.dataset_sha256.as_str()),
            "cursor replay identity differs from the active backtest"
        );
        let engine_state = snapshot
            .engine_state
            .clone()
            .context("engine state is not ready for cursor replay")?;
        let Some(claim_token) = self.acquire_replay_runner_lease()? else {
            return Ok(None);
        };
        job.progress.status = ReplayStatus::Running;
        snapshot.replay_job = Some(job.clone());
        if let Err(error) = self.persist_replay_job(&snapshot) {
            self.release_replay_runner_lease(claim_token)?;
            return Err(error);
        }
        Ok(Some(ReplayRunnerJob {
            replay_id: job.progress.replay_id,
            claim_token,
            target_index: job.progress.target_index,
            backtest_id: job.backtest_id,
            revision_id: job.revision_id,
            symbol: job.symbol,
            dataset_sha256: job.dataset_sha256,
            size: snapshot.candles.len(),
            cursor_index: snapshot.index,
            engine_state,
        }))
    }

    pub async fn heartbeat_replay_runner(&self, replay_id: Uuid, claim_token: Uuid) -> Result<()> {
        let snapshot = self.snapshot.lock().await;
        let job = snapshot
            .replay_job
            .as_ref()
            .context("there is no active cursor replay")?;
        ensure!(
            job.progress.replay_id == replay_id && job.progress.status == ReplayStatus::Running,
            "Replay Runner claim does not match an active job"
        );
        self.renew_replay_runner_lease(claim_token)
    }

    pub async fn apply_replay_runner_progress(
        &self,
        request: ReplayRunnerProgressRequest,
    ) -> Result<bool> {
        let mut snapshot = self.snapshot.lock().await;
        let job = snapshot
            .replay_job
            .as_ref()
            .context("there is no active cursor replay")?
            .clone();
        ensure!(
            job.progress.replay_id == request.replay_id,
            "Runner progress belongs to a different cursor replay"
        );
        if job.progress.status == ReplayStatus::Completed
            && snapshot
                .index
                .is_some_and(|index| request.through_index <= index)
        {
            let backtest_id = snapshot
                .backtest_id
                .context("active backtest has no backtest_id")?;
            let saved = self
                .store_lock()?
                .engine_snapshot(backtest_id, request.through_index)?;
            if saved.as_ref() == Some(&request.engine_state) {
                return Ok(false);
            }
        }
        self.renew_replay_runner_lease(request.claim_token)?;

        if snapshot
            .index
            .is_some_and(|index| request.through_index <= index)
        {
            let backtest_id = snapshot
                .backtest_id
                .context("active backtest has no backtest_id")?;
            let saved = self
                .store_lock()?
                .engine_snapshot(backtest_id, request.through_index)?;
            if saved.as_ref() == Some(&request.engine_state) {
                return Ok(request.through_index < job.progress.target_index);
            }
        }
        ensure!(
            job.progress.status == ReplayStatus::Running
                || job.progress.status == ReplayStatus::Queued,
            "cursor replay is not running"
        );

        let backtest_id = snapshot
            .backtest_id
            .context("active backtest has no backtest_id")?;
        let dataset_size = snapshot.candles.len();
        let dataset_sha256 = snapshot
            .dataset_sha256
            .clone()
            .context("active backtest has no dataset hash")?;
        let current_index = snapshot.index;
        ensure!(
            job.backtest_id == backtest_id
                && job.revision_id == snapshot.revision_id
                && job.dataset_sha256 == dataset_sha256,
            "cursor replay identity differs from the active backtest"
        );
        let expected_from = current_index.map_or(0, |index| index + 1);
        ensure!(
            request.from_index == expected_from
                && request.through_index >= request.from_index
                && request.through_index <= job.progress.target_index
                && request.through_index < dataset_size,
            "cursor replay progress is not contiguous or exceeds its target"
        );
        ensure_supported_engine_state_version(&request.engine_state)?;
        ensure!(
            request
                .engine_state
                .get("backtest_id")
                .and_then(Value::as_str)
                == Some(backtest_id.to_string().as_str())
                && request
                    .engine_state
                    .get("revision_id")
                    .and_then(Value::as_str)
                    == Some(job.revision_id.as_str())
                && request
                    .engine_state
                    .get("dataset_sha256")
                    .and_then(Value::as_str)
                    == Some(dataset_sha256.as_str())
                && engine_state_index(&request.engine_state) == Some(Some(request.through_index))
                && request
                    .engine_state
                    .get("config_hash")
                    .and_then(Value::as_str)
                    .is_some_and(|hash| !hash.is_empty())
                && request
                    .engine_state
                    .get("aggregator")
                    .is_some_and(Value::is_object)
                && request
                    .engine_state
                    .get("indicator")
                    .is_some_and(Value::is_object)
                && request
                    .engine_state
                    .get("executor")
                    .is_some_and(Value::is_object),
            "Runner engine_state does not match the cursor replay"
        );

        let output = parse_runner_output_records(
            request.from_index,
            request.through_index,
            &request.indicator_values,
            &request.indicator_markers,
            &request.strategy_signals,
            &request.execution_intents,
        )?;
        let portfolio_snapshots = parse_portfolio_snapshot_records(
            &request.portfolio_snapshots,
            Some(request.from_index),
            request.through_index,
        )?;
        let mut next_job = job;
        next_job.progress.processed_index = Some(request.through_index);
        let completed = request.through_index == next_job.progress.target_index;
        next_job.progress.status = if completed {
            ReplayStatus::Completed
        } else {
            ReplayStatus::Running
        };
        {
            let mut store = self.store_lock()?;
            let mut persisted = store.app_state()?;
            ensure!(
                persisted.backtest_id == Some(backtest_id.to_string())
                    && persisted.cursor_index == current_index
                    && persisted.dataset_sha256.as_deref() == Some(dataset_sha256.as_str()),
                "Master state changed while cursor replay was processing"
            );
            persisted.cursor_index = Some(request.through_index);
            persisted.engine_state = Some(serde_json::to_string(&request.engine_state)?);
            persisted.replay_job = Some(serde_json::to_string(&next_job)?);
            let mut pipe = redis::pipe();
            pipe.atomic();
            store.queue_truncate_backtest_after(
                &mut pipe,
                backtest_id,
                Some(request.through_index),
            )?;
            for record in &output.indicators {
                store.queue_indicator_value(&mut pipe, backtest_id, record)?;
            }
            for record in &output.indicator_markers {
                store.queue_indicator_marker(&mut pipe, backtest_id, record)?;
            }
            for record in &output.signals {
                store.queue_strategy_signal(&mut pipe, backtest_id, record)?;
            }
            for record in &output.executions {
                store.queue_execution_intent(&mut pipe, backtest_id, record)?;
            }
            store.queue_engine_snapshot(
                &mut pipe,
                backtest_id,
                i64::try_from(request.through_index)?,
                &request.engine_state,
            )?;
            for (index, portfolio) in &portfolio_snapshots {
                store.queue_portfolio_snapshot(
                    &mut pipe,
                    backtest_id,
                    i64::try_from(*index)?,
                    portfolio,
                )?;
            }
            if let Some(portfolio) = request.engine_state.pointer("/executor/portfolio") {
                store.queue_portfolio_snapshot(
                    &mut pipe,
                    backtest_id,
                    i64::try_from(request.through_index)?,
                    portfolio,
                )?;
            }
            store.queue_app_state(&mut pipe, &persisted);
            execute_atomic(&mut store, pipe)?;
        }

        snapshot.index = Some(request.through_index);
        snapshot.engine_state = Some(request.engine_state);
        snapshot.replay_job = Some(next_job);
        if completed {
            self.release_replay_runner_lease(request.claim_token)?;
        }
        drop(snapshot);
        self.publish_current_update().await;
        Ok(!completed)
    }

    pub async fn fail_replay(
        &self,
        replay_id: Uuid,
        claim_token: Uuid,
        error: String,
    ) -> Result<()> {
        let mut snapshot = self.snapshot.lock().await;
        let Some(job) = snapshot.replay_job.as_mut() else {
            return Ok(());
        };
        if job.progress.replay_id != replay_id || job.progress.status != ReplayStatus::Running {
            return Ok(());
        }
        self.renew_replay_runner_lease(claim_token)?;
        job.progress.status = ReplayStatus::Failed;
        job.progress.error = Some(error.chars().take(1_000).collect());
        self.persist_replay_job(&snapshot)?;
        self.release_replay_runner_lease(claim_token)?;
        drop(snapshot);
        self.publish_current_update().await;
        Ok(())
    }

    fn acquire_finish_runner_lease(&self) -> Result<Option<Uuid>> {
        let mut leases = self
            .runner_leases
            .lock()
            .map_err(|_| anyhow::anyhow!("Runner lease mutex poisoned"))?;
        if leases
            .finish
            .as_ref()
            .is_some_and(|lease| lease.expires_at > Instant::now())
        {
            return Ok(None);
        }
        let token = Uuid::new_v4();
        leases.finish = Some(RunnerLease {
            token,
            expires_at: Instant::now() + RUNNER_LEASE_DURATION,
        });
        Ok(Some(token))
    }

    fn acquire_replay_runner_lease(&self) -> Result<Option<Uuid>> {
        let mut leases = self
            .runner_leases
            .lock()
            .map_err(|_| anyhow::anyhow!("Runner lease mutex poisoned"))?;
        if leases
            .replay
            .as_ref()
            .is_some_and(|lease| lease.expires_at > Instant::now())
        {
            return Ok(None);
        }
        let token = Uuid::new_v4();
        leases.replay = Some(RunnerLease {
            token,
            expires_at: Instant::now() + RUNNER_LEASE_DURATION,
        });
        Ok(Some(token))
    }

    fn finish_runner_lease_is_active(&self) -> Result<bool> {
        let mut leases = self
            .runner_leases
            .lock()
            .map_err(|_| anyhow::anyhow!("Runner lease mutex poisoned"))?;
        let active = leases
            .finish
            .as_ref()
            .is_some_and(|lease| lease.expires_at > Instant::now());
        if !active {
            leases.finish = None;
        }
        Ok(active)
    }

    fn renew_finish_runner_lease(&self, token: Uuid) -> Result<()> {
        let mut leases = self
            .runner_leases
            .lock()
            .map_err(|_| anyhow::anyhow!("Runner lease mutex poisoned"))?;
        let lease = leases
            .finish
            .as_mut()
            .context("Finish Runner lease has expired or was replaced")?;
        ensure!(
            lease.token == token && lease.expires_at > Instant::now(),
            "Finish Runner lease has expired or was replaced"
        );
        lease.expires_at = Instant::now() + RUNNER_LEASE_DURATION;
        Ok(())
    }

    fn renew_replay_runner_lease(&self, token: Uuid) -> Result<()> {
        let mut leases = self
            .runner_leases
            .lock()
            .map_err(|_| anyhow::anyhow!("Runner lease mutex poisoned"))?;
        let lease = leases
            .replay
            .as_mut()
            .context("Replay Runner lease has expired or was replaced")?;
        ensure!(
            lease.token == token && lease.expires_at > Instant::now(),
            "Replay Runner lease has expired or was replaced"
        );
        lease.expires_at = Instant::now() + RUNNER_LEASE_DURATION;
        Ok(())
    }

    fn release_finish_runner_lease(&self, token: Uuid) -> Result<()> {
        let mut leases = self
            .runner_leases
            .lock()
            .map_err(|_| anyhow::anyhow!("Runner lease mutex poisoned"))?;
        if leases
            .finish
            .as_ref()
            .is_some_and(|lease| lease.token == token)
        {
            leases.finish = None;
        }
        Ok(())
    }

    fn release_replay_runner_lease(&self, token: Uuid) -> Result<()> {
        let mut leases = self
            .runner_leases
            .lock()
            .map_err(|_| anyhow::anyhow!("Runner lease mutex poisoned"))?;
        if leases
            .replay
            .as_ref()
            .is_some_and(|lease| lease.token == token)
        {
            leases.replay = None;
        }
        Ok(())
    }

    fn clear_finish_runner_lease(&self) -> Result<()> {
        let mut leases = self
            .runner_leases
            .lock()
            .map_err(|_| anyhow::anyhow!("Runner lease mutex poisoned"))?;
        leases.finish = None;
        Ok(())
    }

    fn clear_replay_runner_lease(&self) -> Result<()> {
        let mut leases = self
            .runner_leases
            .lock()
            .map_err(|_| anyhow::anyhow!("Runner lease mutex poisoned"))?;
        leases.replay = None;
        Ok(())
    }

    fn persist_finish_job(&self, snapshot: &Snapshot) -> Result<()> {
        let mut store = self.store_lock()?;
        let mut persisted = store.app_state()?;
        persisted.finish_job = snapshot
            .finish_job
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let mut pipe = redis::pipe();
        pipe.atomic();
        store.queue_app_state(&mut pipe, &persisted);
        if let Some(job) = snapshot.finish_job.as_ref() {
            let serialized_progress = serde_json::to_string(&job.progress)?;
            store.queue_finish_request(&mut pipe, job.idempotency_key, &serialized_progress);
        }
        execute_atomic(&mut store, pipe)
    }

    fn persist_replay_job(&self, snapshot: &Snapshot) -> Result<()> {
        let mut store = self.store_lock()?;
        let mut persisted = store.app_state()?;
        persisted.replay_job = snapshot
            .replay_job
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let mut pipe = redis::pipe();
        pipe.atomic();
        store.queue_app_state(&mut pipe, &persisted);
        execute_atomic(&mut store, pipe)
    }

    fn finish_request_progress(&self, idempotency_key: Uuid) -> Result<Option<FinishProgress>> {
        self.store_lock()?
            .finish_request(idempotency_key)?
            .map(|value| {
                serde_json::from_str(&value)
                    .context("persisted Finish idempotency record is invalid JSON")
            })
            .transpose()
    }

    pub async fn recovery_state(&self) -> Result<EngineRecoveryState> {
        let snapshot = self.snapshot.lock().await;
        let pending = self.store_lock()?.first_outbox()?;
        let (pending_event_id, pending_op_seq) = match pending {
            Some(row) => (Some(Uuid::parse_str(&row.event_id)?), Some(row.id)),
            None => (None, None),
        };
        Ok(EngineRecoveryState {
            status: snapshot.view(),
            engine_state: snapshot.engine_state.clone(),
            pending_event_id,
            pending_op_seq,
            finish_progress: snapshot.finish_job.as_ref().map(|job| job.progress.clone()),
        })
    }

    pub async fn engine_state_at_cursor(
        &self,
        backtest_id: Uuid,
        index: usize,
    ) -> Result<Option<Value>> {
        let snapshot = self.snapshot.lock().await;
        ensure!(
            matches!(snapshot.status, BacktestStatus::Ready)
                && snapshot.backtest_id == Some(backtest_id),
            "requested backtest is not active"
        );
        ensure!(
            index < snapshot.candles.len(),
            "cursor index is outside the dataset"
        );
        let dataset_sha256 = snapshot
            .dataset_sha256
            .as_deref()
            .context("active backtest has no dataset hash")?;
        let backtest_id_string = backtest_id.to_string();
        let Some(engine_state) = self.store_lock()?.engine_snapshot(backtest_id, index)? else {
            return Ok(None);
        };
        ensure!(
            engine_state_matches(
                &engine_state,
                &backtest_id_string,
                dataset_sha256,
                Some(index),
            ) && engine_state.get("revision_id").and_then(Value::as_str)
                == Some(snapshot.revision_id.as_str()),
            "confirmed engine state does not match the requested cursor"
        );
        Ok(Some(engine_state))
    }

    pub async fn portfolio_at_cursor(
        &self,
        backtest_id: Uuid,
        index: usize,
    ) -> Result<Option<Value>> {
        let snapshot = self.snapshot.lock().await;
        ensure!(
            matches!(snapshot.status, BacktestStatus::Ready)
                && snapshot.backtest_id == Some(backtest_id),
            "requested backtest is not active"
        );
        ensure!(
            index < snapshot.candles.len(),
            "cursor index is outside the dataset"
        );
        ensure!(
            snapshot
                .index
                .is_some_and(|confirmed_index| index <= confirmed_index),
            "requested cursor is beyond the confirmed backtest state"
        );
        let Some((as_of_index, portfolio)) = self
            .store_lock()?
            .portfolio_snapshot_at_or_before(backtest_id, index)?
        else {
            return Ok(None);
        };
        ensure!(
            as_of_index <= i64::try_from(index)?,
            "portfolio snapshot is newer than the requested cursor"
        );
        ensure!(
            portfolio.is_object(),
            "persisted portfolio snapshot is not an object"
        );
        Ok(Some(serde_json::json!({
            "backtest_id": backtest_id.to_string(),
            "revision_id": snapshot.revision_id.clone(),
            "index": index,
            "as_of_index": as_of_index,
            "portfolio": portfolio,
        })))
    }

    pub fn subscribe_updates(&self) -> broadcast::Receiver<MasterUpdate> {
        self.updates.subscribe()
    }

    /// Returns a stable update for a new WebSocket subscriber, if no operation is pending.
    pub async fn current_update(&self) -> Result<(u64, Option<MasterUpdate>)> {
        let snapshot = self.snapshot.lock().await;
        let sequence = self.update_sequence.load(Ordering::Acquire);
        let pending = self.store_lock()?.has_pending_outbox()?;
        if pending {
            return Ok((sequence, None));
        }

        self.build_update(&snapshot, sequence)
            .map(|update| (sequence, Some(update)))
    }

    pub async fn candles_page(
        &self,
        backtest_id: Uuid,
        from: usize,
        limit: usize,
    ) -> Result<Vec<IndexedCandle>> {
        ensure!(
            limit > 0 && limit <= 5_000,
            "limit must be between 1 and 5000"
        );
        let snapshot = self.snapshot.lock().await;
        ensure!(
            snapshot.backtest_id == Some(backtest_id),
            "requested backtest is not active"
        );
        ensure!(
            from <= snapshot.candles.len(),
            "start index is outside the dataset"
        );
        Ok(snapshot
            .candles
            .iter()
            .enumerate()
            .skip(from)
            .take(limit)
            .map(|(index, candle)| IndexedCandle {
                index,
                candle: candle.clone(),
            })
            .collect())
    }

    pub async fn chart_bars_page(
        &self,
        backtest_id: Uuid,
        from: usize,
        limit: usize,
    ) -> Result<ChartBarsPage> {
        ensure!(
            limit > 0 && limit <= 5_000,
            "limit must be between 1 and 5000"
        );

        let snapshot = self.snapshot.lock().await;
        ensure!(
            matches!(snapshot.status, BacktestStatus::Ready),
            "no backtest is loaded"
        );
        ensure!(
            snapshot.backtest_id == Some(backtest_id),
            "requested backtest is not active"
        );
        let dataset_size = snapshot.candles.len();
        ensure!(from <= dataset_size, "start index is outside the dataset");
        let requested_end = from
            .checked_add(limit)
            .context("chart range exceeds supported range")?;
        let through_exclusive = requested_end.min(dataset_size);
        let engine_state = snapshot
            .engine_state
            .as_ref()
            .context("engine state is not ready")?;
        let backtest_id_string = backtest_id.to_string();
        ensure!(
            engine_state.get("backtest_id").and_then(Value::as_str)
                == Some(backtest_id_string.as_str()),
            "engine state does not match the active backtest"
        );
        ensure!(
            engine_state
                .get("revision_id")
                .and_then(Value::as_str)
                .unwrap_or("builtin")
                == snapshot.revision_id.as_str(),
            "engine state does not match the active revision"
        );
        ensure!(
            engine_state.get("dataset_sha256").and_then(Value::as_str)
                == snapshot.dataset_sha256.as_deref(),
            "engine state does not match the active dataset"
        );
        let timeframes = chart::parse_timeframes(engine_state)?;
        let dataset_sha256 = snapshot.dataset_sha256.clone();
        let revision_id = snapshot.revision_id.clone();

        // Lock order is snapshot -> chart cache. No other path acquires these
        // locks in the opposite order.
        let mut cache = self.chart_cache.lock().await;
        if !cache.as_ref().is_some_and(|cache| {
            cache.matches(
                backtest_id,
                &revision_id,
                dataset_sha256.as_deref(),
                &timeframes,
            )
        }) {
            *cache = Some(ChartAggregationCache::new(
                backtest_id,
                revision_id,
                dataset_sha256,
                timeframes,
            ));
        }

        let aggregation = cache.as_mut().expect("chart cache was initialized");
        let processed_count = aggregation.processed_count();
        let new_candles = if processed_count < through_exclusive {
            snapshot.candles[processed_count..through_exclusive].to_vec()
        } else {
            Vec::new()
        };
        drop(snapshot);

        if !new_candles.is_empty() {
            if let Err(error) = aggregation.process(processed_count, &new_candles, dataset_size) {
                *cache = None;
                return Err(error);
            }
        }
        Ok(aggregation.page(from, through_exclusive))
    }

    pub async fn indicator_values_page(
        &self,
        backtest_id: Uuid,
        from: usize,
        limit: usize,
    ) -> Result<Vec<IndicatorValuePoint>> {
        ensure!(
            limit > 0 && limit <= 5_000,
            "limit must be between 1 and 5000"
        );
        let snapshot = self.snapshot.lock().await;
        ensure!(
            snapshot.backtest_id == Some(backtest_id),
            "requested backtest is not active"
        );
        ensure!(
            from <= snapshot.candles.len(),
            "start index is outside the dataset"
        );
        let to = from.saturating_add(limit).min(snapshot.candles.len());
        self.store_lock()?
            .indicator_values(backtest_id, from, to)?
            .into_iter()
            .map(|record| {
                Ok(IndicatorValuePoint {
                    name: record.name,
                    timeframe: record.timeframe,
                    value: record.value,
                    completed_at_index: record.completed_at_index,
                })
            })
            .collect()
    }

    pub async fn indicator_markers_page(
        &self,
        backtest_id: Uuid,
        from: usize,
        limit: usize,
    ) -> Result<Vec<Value>> {
        ensure!(
            limit > 0 && limit <= 5_000,
            "limit must be between 1 and 5000"
        );
        let snapshot = self.snapshot.lock().await;
        ensure!(
            snapshot.backtest_id == Some(backtest_id),
            "requested backtest is not active"
        );
        ensure!(
            from <= snapshot.candles.len(),
            "start index is outside the dataset"
        );
        let to = from.saturating_add(limit).min(snapshot.candles.len());
        self.store_lock()?.indicator_markers(backtest_id, from, to)
    }

    pub async fn strategy_signals_page(
        &self,
        backtest_id: Uuid,
        from: usize,
        limit: usize,
    ) -> Result<Vec<Value>> {
        ensure!(
            limit > 0 && limit <= 5_000,
            "limit must be between 1 and 5000"
        );
        let snapshot = self.snapshot.lock().await;
        ensure!(
            snapshot.backtest_id == Some(backtest_id),
            "requested backtest is not active"
        );
        ensure!(
            from <= snapshot.candles.len(),
            "start index is outside the dataset"
        );
        let to = from.saturating_add(limit).min(snapshot.candles.len());
        self.store_lock()?.strategy_signals(backtest_id, from, to)
    }

    pub async fn execution_intents_page(
        &self,
        backtest_id: Uuid,
        from: usize,
        limit: usize,
    ) -> Result<Vec<Value>> {
        ensure!(
            limit > 0 && limit <= 5_000,
            "limit must be between 1 and 5000"
        );
        let snapshot = self.snapshot.lock().await;
        ensure!(
            snapshot.backtest_id == Some(backtest_id),
            "requested backtest is not active"
        );
        ensure!(
            from <= snapshot.candles.len(),
            "start index is outside the dataset"
        );
        let to = from.saturating_add(limit).min(snapshot.candles.len());
        self.store_lock()?.execution_intents(backtest_id, from, to)
    }

    async fn navigate(&self, forward: bool, request_id: Uuid) -> Result<BacktestView> {
        let operation_name = if forward { "next" } else { "prev" };
        let batch_size = self.playback_batch_size.load(Ordering::Acquire);
        {
            let mut current = self.snapshot.lock().await;
            ensure!(
                !current
                    .finish_job
                    .as_ref()
                    .is_some_and(|job| job.progress.status.is_active()),
                "cursor navigation is disabled while Finish is running"
            );
            ensure!(
                !current
                    .replay_job
                    .as_ref()
                    .is_some_and(|job| job.progress.status.is_active()),
                "cursor navigation is disabled while cursor replay is running"
            );
            if let Some(request) = self.cursor_request(request_id, operation_name)? {
                if let Some(response) = request.response {
                    return Ok(response);
                }
                ensure!(
                    request.event_id.is_some(),
                    "idempotency record has neither a result nor a pending event"
                );
            } else {
                ensure!(
                    matches!(current.status, BacktestStatus::Ready),
                    "no backtest is loaded"
                );
                self.ensure_no_pending_operation()?;

                let next_index = if forward {
                    let last_index = current.candles.len().saturating_sub(1);
                    match current.index {
                        None if !current.candles.is_empty() => {
                            Some((batch_size - 1).min(last_index))
                        }
                        Some(index) if index + 1 < current.candles.len() => {
                            Some(index.saturating_add(batch_size).min(last_index))
                        }
                        _ => current.index,
                    }
                } else {
                    match current.index {
                        Some(index) if index > 0 => Some(index.saturating_sub(batch_size)),
                        _ => current.index,
                    }
                };

                if next_index == current.index {
                    let view = current.view();
                    self.persist_noop_request(request_id, operation_name, &view)?;
                    return Ok(view);
                }

                let event_view = current.view_at(next_index);
                let (cursor_operation, base_state) = match next_index {
                    Some(target_index) => {
                        if forward {
                            let backtest_id = current
                                .backtest_id
                                .context("ready state has no backtest_id")?;
                            let dataset_sha256 = current
                                .dataset_sha256
                                .as_deref()
                                .context("ready state has no dataset hash")?;
                            match current.engine_state.clone() {
                                Some(state)
                                    if engine_state_matches(
                                        &state,
                                        &backtest_id.to_string(),
                                        dataset_sha256,
                                        current.index,
                                    ) =>
                                {
                                    (CursorOperation::Advance, Some(state))
                                }
                                _ => (CursorOperation::Replay, None),
                            }
                        } else {
                            if let Some(state) = self.engine_snapshot(
                                current
                                    .backtest_id
                                    .context("ready state has no backtest_id")?,
                                target_index,
                            )? {
                                (CursorOperation::Restore, Some(state))
                            } else {
                                (CursorOperation::Replay, None)
                            }
                        }
                    }
                    None => (CursorOperation::Reset, None),
                };
                let event_candles = if matches!(cursor_operation, CursorOperation::Advance) {
                    let target_index =
                        next_index.context("advance operation has no target index")?;
                    let first_index = current.index.map_or(0, |index| index + 1);
                    current.candles[first_index..=target_index]
                        .iter()
                        .cloned()
                        .enumerate()
                        .map(|(offset, candle)| IndexedCandle {
                            index: first_index + offset,
                            candle,
                        })
                        .collect()
                } else {
                    Vec::new()
                };

                if current
                    .finish_job
                    .as_ref()
                    .is_some_and(|job| !job.progress.status.is_active())
                {
                    current.finish_job = None;
                }
                self.persist_index(
                    &current,
                    next_index,
                    &event_view,
                    cursor_operation,
                    base_state,
                    event_candles,
                    request_id,
                    operation_name,
                )?;
                current.index = next_index;
            }
        }

        self.wait_for_cursor_request(request_id, operation_name)
            .await
    }

    fn persist_activation(
        &self,
        snapshot: &Snapshot,
        view: &BacktestView,
        request_id: Uuid,
        operation: &str,
    ) -> Result<Uuid> {
        let mut store = self.store_lock()?;
        let mut persisted = app_state_record(snapshot, None)?;
        persisted.engine_state = None;
        let row = create_cursor_event(
            &mut store,
            view,
            CursorOperation::Reset,
            None,
            Vec::new(),
            Some(request_id),
        )?;
        let request = CursorRequestRecord {
            operation: operation.to_string(),
            event_id: Some(row.event_id.clone()),
            response_json: None,
            error_message: None,
        };
        let mut pipe = redis::pipe();
        pipe.atomic();
        store.queue_app_state(&mut pipe, &persisted);
        store.queue_outbox(&mut pipe, &row)?;
        store.queue_cursor_request(&mut pipe, request_id, &request)?;
        execute_atomic(&mut store, pipe)?;
        Uuid::parse_str(&row.event_id).context("created outbox event_id is invalid")
    }

    #[allow(clippy::too_many_arguments)]
    fn persist_index(
        &self,
        snapshot: &Snapshot,
        index: Option<usize>,
        event_view: &BacktestView,
        operation: CursorOperation,
        base_state: Option<Value>,
        candles: Vec<IndexedCandle>,
        request_id: Uuid,
        request_operation: &str,
    ) -> Result<Uuid> {
        let mut store = self.store_lock()?;
        let mut persisted = store.app_state()?;
        ensure!(
            persisted.status == "ready"
                && persisted.symbol == snapshot.symbol
                && persisted.dataset_size == snapshot.candles.len()
                && persisted.dataset_sha256 == snapshot.dataset_sha256
                && persisted.backtest_id == snapshot.backtest_id.map(|id| id.to_string()),
            "persisted backtest does not match in-memory state"
        );
        persisted.cursor_index = index;
        persisted.finish_job = snapshot
            .finish_job
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let row = create_cursor_event(
            &mut store,
            event_view,
            operation,
            base_state,
            candles,
            Some(request_id),
        )?;
        let request = CursorRequestRecord {
            operation: request_operation.to_string(),
            event_id: Some(row.event_id.clone()),
            response_json: None,
            error_message: None,
        };
        let mut pipe = redis::pipe();
        pipe.atomic();
        store.queue_app_state(&mut pipe, &persisted);
        store.queue_outbox(&mut pipe, &row)?;
        store.queue_cursor_request(&mut pipe, request_id, &request)?;
        execute_atomic(&mut store, pipe)?;
        Uuid::parse_str(&row.event_id).context("created outbox event_id is invalid")
    }

    pub(crate) fn next_cursor_event(&self) -> Result<Option<PendingCursorEvent>> {
        let now = unix_timestamp()?;
        let row = self.store_lock()?.all_outbox()?.into_iter().find(|row| {
            row.published_at
                .is_none_or(|published_at| published_at < now - PUBLISH_RETRY_SECONDS)
        });
        row.map(|row| {
            Ok(PendingCursorEvent {
                id: row.id,
                event_id: Uuid::parse_str(&row.event_id)
                    .context("outbox contains an invalid cursor event id")?,
                payload: row.payload,
            })
        })
        .transpose()
    }

    pub(crate) fn mark_cursor_event_published(&self, id: i64) -> Result<()> {
        let mut store = self.store_lock()?;
        if let Some(mut row) = store.outbox(id)? {
            row.published_at = Some(unix_timestamp()?);
            let mut pipe = redis::pipe();
            pipe.atomic();
            store.queue_outbox(&mut pipe, &row)?;
            execute_atomic(&mut store, pipe)?;
        }
        Ok(())
    }

    /// Persists an Engine result and advances the stable state atomically. Returns false for
    /// a stale result that no longer corresponds to the pending operation.
    pub(crate) async fn apply_engine_result(&self, payload: &[u8]) -> Result<bool> {
        let result: EngineResult =
            serde_json::from_slice(payload).context("invalid engine result JSON")?;
        ensure!(
            result.schema_version == 1,
            "unsupported engine result schema version"
        );

        let mut snapshot = self.snapshot.lock().await;
        let mut store = self.store_lock()?;

        if store.processed_event(result.event_id)? {
            return Ok(true);
        }

        let Some(pending) = store.outbox_by_event(&result.event_id.to_string())? else {
            if store.outbox(result.op_seq)?.is_some() {
                bail!("engine result event_id does not match pending operation");
            }
            return Ok(false);
        };
        let event: CursorEvent = serde_json::from_slice(&pending.payload)
            .context("pending cursor event has invalid JSON")?;
        ensure!(
            event.op_seq == result.op_seq,
            "engine result op_seq does not match pending event"
        );
        ensure!(
            event.state.backtest_id.map(|id| id.to_string()) == result.backtest_id,
            "engine result backtest_id does not match pending event"
        );
        ensure!(
            event.state.index == result.cursor_index,
            "engine result cursor_index does not match pending event"
        );
        if let Some(error) = result.error.as_deref() {
            bail!(
                "engine failed to process cursor event: {}",
                error.chars().take(1_000).collect::<String>()
            );
        }
        let engine_state = result
            .engine_state
            .as_ref()
            .context("engine result is missing engine_state")?;
        ensure_supported_engine_state_version(engine_state)?;
        ensure!(
            event.state.revision_id
                == engine_state
                    .get("revision_id")
                    .and_then(Value::as_str)
                    .unwrap_or("builtin"),
            "engine_state revision_id does not match pending event"
        );
        ensure!(
            result.indicator_values.len() <= MAX_ENGINE_INDICATOR_VALUES,
            "engine result contains too many indicator values"
        );
        ensure!(
            result.indicator_markers.len() <= MAX_ENGINE_INDICATOR_MARKERS,
            "engine result contains too many indicator markers"
        );
        ensure!(
            result.strategy_signals.len() <= MAX_ENGINE_STRATEGY_SIGNALS,
            "engine result contains too many strategy signals"
        );
        ensure!(
            result.execution_intents.len() <= MAX_ENGINE_EXECUTION_INTENTS,
            "engine result contains too many execution intents"
        );
        let mut indicator_records = Vec::new();
        for value in &result.indicator_values {
            let name = value
                .get("name")
                .and_then(Value::as_str)
                .context("indicator output is missing its name")?;
            let timeframe = value
                .get("timeframe")
                .and_then(Value::as_str)
                .context("indicator output is missing its timeframe")?;
            let completed_at_index = value
                .get("completedAtIndex")
                .and_then(Value::as_u64)
                .context("indicator output has an invalid completedAtIndex")?;
            ensure!(
                !name.trim().is_empty() && name.len() <= 128,
                "indicator output name is empty or too long"
            );
            ensure!(timeframe.len() <= 32, "indicator timeframe is too long");
            ensure!(
                completed_at_index <= result.cursor_index.unwrap_or(0) as u64,
                "indicator output points beyond the current cursor"
            );
            let value = match value.get("value") {
                Some(Value::Null) => None,
                Some(number) => {
                    let number = number
                        .as_f64()
                        .context("indicator output value must be numeric or null")?;
                    ensure!(number.is_finite(), "indicator output value is not finite");
                    Some(number)
                }
                None => bail!("indicator output is missing its value"),
            };
            indicator_records.push(IndicatorRecord {
                name: name.to_string(),
                timeframe: timeframe.to_string(),
                value,
                completed_at_index: usize::try_from(completed_at_index)?,
            });
        }
        let indicator_markers = parse_indicator_marker_records(
            &result.indicator_markers,
            None,
            result.cursor_index.unwrap_or(0),
        )?;
        let mut signal_records = Vec::new();
        for signal in &result.strategy_signals {
            let signal_id = signal
                .get("id")
                .and_then(Value::as_str)
                .context("strategy signal is missing its id")?;
            let strategy = signal
                .get("strategy")
                .and_then(Value::as_str)
                .context("strategy signal is missing its strategy name")?;
            let action = signal
                .get("action")
                .and_then(Value::as_str)
                .context("strategy signal is missing its action")?;
            let timeframe = signal
                .get("timeframe")
                .and_then(Value::as_str)
                .context("strategy signal is missing its timeframe")?;
            let completed_at_index = signal
                .get("completedAtIndex")
                .and_then(Value::as_u64)
                .context("strategy signal has an invalid completedAtIndex")?;
            ensure!(
                !signal_id.trim().is_empty() && signal_id.len() <= 256,
                "strategy signal id is empty or too long"
            );
            ensure!(
                !strategy.trim().is_empty() && strategy.len() <= 128,
                "strategy signal name is empty or too long"
            );
            ensure!(
                !timeframe.trim().is_empty() && timeframe.len() <= 32,
                "strategy signal timeframe is empty or too long"
            );
            ensure!(
                action == "buy" || action == "sell",
                "strategy signal action must be buy or sell"
            );
            ensure!(
                completed_at_index <= result.cursor_index.unwrap_or(0) as u64,
                "strategy signal points beyond the current cursor"
            );
            for field in ["fastValue", "slowValue"] {
                let number = signal
                    .get(field)
                    .and_then(Value::as_f64)
                    .with_context(|| format!("strategy signal has an invalid {field}"))?;
                ensure!(number.is_finite(), "strategy signal {field} is not finite");
            }
            signal_records.push(SignalRecord {
                id: signal_id.to_string(),
                completed_at_index: usize::try_from(completed_at_index)?,
                payload: signal.clone(),
            });
        }
        let execution_records = parse_execution_records(
            &result.execution_intents,
            None,
            result.cursor_index.unwrap_or(0),
        )?;
        let portfolio_snapshots = parse_portfolio_snapshot_records(
            &result.portfolio_snapshots,
            None,
            result.cursor_index.unwrap_or(0),
        )?;
        ensure!(
            engine_state.get("backtest_id").and_then(Value::as_str)
                == result.backtest_id.as_deref(),
            "engine_state backtest_id does not match engine result"
        );
        ensure!(
            engine_state
                .get("config_hash")
                .and_then(Value::as_str)
                .is_some_and(|hash| !hash.is_empty())
                && engine_state.get("aggregator").is_some_and(Value::is_object)
                && engine_state.get("indicator").is_some_and(Value::is_object)
                && engine_state.get("executor").is_some_and(Value::is_object),
            "engine_state is missing a component snapshot or configuration hash"
        );
        ensure!(
            engine_state.get("dataset_sha256").and_then(Value::as_str)
                == event.state.dataset_sha256.as_deref(),
            "engine_state dataset hash does not match pending event"
        );
        let state_index = engine_state.get("cursor_index");
        ensure!(
            match (state_index, result.cursor_index) {
                (Some(Value::Null), None) => true,
                (Some(value), Some(index)) => value.as_u64() == Some(index as u64),
                _ => false,
            },
            "engine_state cursor_index does not match engine result"
        );

        let mut persisted = store.app_state()?;
        ensure!(
            persisted.backtest_id == result.backtest_id
                && persisted.cursor_index == result.cursor_index
                && persisted.dataset_sha256 == event.state.dataset_sha256,
            "Master cursor changed while awaiting engine_state"
        );
        persisted.engine_state = Some(serde_json::to_string(engine_state)?);

        let request_id = pending
            .request_id
            .as_deref()
            .map(Uuid::parse_str)
            .transpose()
            .context("pending cursor event contains an invalid request_id")?;
        let request = if let Some(request_id) = request_id {
            let mut request = store
                .cursor_request(request_id)?
                .context("cursor idempotency record is missing for pending event")?;
            ensure!(
                request.event_id.as_deref() == Some(result.event_id.to_string().as_str())
                    && request.response_json.is_none(),
                "cursor idempotency record does not match pending event"
            );
            request.response_json = Some(serde_json::to_string(&event.state)?);
            Some((request_id, request))
        } else {
            None
        };

        let mut pipe = redis::pipe();
        pipe.atomic();
        if let Some(backtest_id) = result
            .backtest_id
            .as_deref()
            .map(Uuid::parse_str)
            .transpose()
            .context("engine result contains an invalid backtest_id")?
        {
            store.queue_truncate_backtest_after(&mut pipe, backtest_id, result.cursor_index)?;
            for record in &indicator_records {
                store.queue_indicator_value(&mut pipe, backtest_id, record)?;
            }
            for record in &indicator_markers {
                store.queue_indicator_marker(&mut pipe, backtest_id, record)?;
            }
            for record in &signal_records {
                store.queue_strategy_signal(&mut pipe, backtest_id, record)?;
            }
            for record in &execution_records {
                store.queue_execution_intent(&mut pipe, backtest_id, record)?;
            }
            store.queue_engine_snapshot(
                &mut pipe,
                backtest_id,
                result
                    .cursor_index
                    .map(i64::try_from)
                    .transpose()?
                    .unwrap_or(-1),
                engine_state,
            )?;
            for (index, portfolio) in &portfolio_snapshots {
                store.queue_portfolio_snapshot(
                    &mut pipe,
                    backtest_id,
                    i64::try_from(*index)?,
                    portfolio,
                )?;
            }
            if let Some(portfolio) = engine_state.pointer("/executor/portfolio") {
                store.queue_portfolio_snapshot(
                    &mut pipe,
                    backtest_id,
                    result
                        .cursor_index
                        .map(i64::try_from)
                        .transpose()?
                        .unwrap_or(-1),
                    portfolio,
                )?;
            }
        }
        store.queue_app_state(&mut pipe, &persisted);
        if let Some((request_id, request)) = request.as_ref() {
            store.queue_cursor_request(&mut pipe, *request_id, request)?;
        }
        store.queue_processed_event(&mut pipe, result.event_id, result.op_seq);
        store.queue_delete_outbox(&mut pipe, &pending);
        store.queue_delete_engine_failure(&mut pipe, result.op_seq);
        execute_atomic(&mut store, pipe)?;

        snapshot.engine_state = Some(engine_state.clone());
        drop(store);
        if self.should_publish_view_update() {
            let sequence = self.update_sequence.fetch_add(1, Ordering::AcqRel) + 1;
            match self.build_update(&snapshot, sequence) {
                Ok(update) => {
                    let _ = self.updates.send(update);
                }
                Err(error) => eprintln!("could not build Master WebSocket update: {error:#}"),
            }
        }
        self.operation_completed.notify_waiters();
        Ok(true)
    }

    fn should_publish_view_update(&self) -> bool {
        let speed = self.playback_speed.load(Ordering::Acquire);
        let expected_interval = playback_delay(speed);
        let should_limit = self.playback_is_playing.load(Ordering::Acquire)
            && self.limit_view_updates.load(Ordering::Acquire)
            && expected_interval < VIEW_UPDATE_INTERVAL;
        let mut last_update = self
            .last_view_update
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let now = Instant::now();
        if should_limit
            && last_update.is_some_and(|last| now.duration_since(last) < VIEW_UPDATE_INTERVAL)
        {
            return false;
        }
        *last_update = Some(now);
        true
    }

    pub(crate) async fn publish_current_update(&self) {
        let snapshot = self.snapshot.lock().await;
        let pending = match self
            .store_lock()
            .and_then(|mut store| store.has_pending_outbox())
        {
            Ok(pending) => pending,
            Err(error) => {
                eprintln!("could not check Master state before publishing: {error:#}");
                return;
            }
        };
        if pending {
            return;
        }

        let sequence = self.update_sequence.fetch_add(1, Ordering::AcqRel) + 1;
        match self.build_update(&snapshot, sequence) {
            Ok(update) => {
                let _ = self.updates.send(update);
                *self
                    .last_view_update
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Instant::now());
            }
            Err(error) => eprintln!("could not build final Master WebSocket update: {error:#}"),
        }
    }

    /// Retries invalid engine results a bounded number of times, then records a terminal
    /// failure and rolls the cursor back to the last engine-confirmed position.
    pub(crate) async fn record_engine_result_failure(
        &self,
        payload: &[u8],
        header_op_seq: Option<i64>,
        error: &str,
    ) -> Result<EngineResultFailureDisposition> {
        let body = serde_json::from_slice::<Value>(payload).ok();
        let body_op_seq = body
            .as_ref()
            .and_then(|value| value.get("op_seq").and_then(Value::as_i64));
        let body_event_id = body
            .as_ref()
            .and_then(|value| value.get("event_id").and_then(Value::as_str));

        let mut snapshot = self.snapshot.lock().await;
        let mut store = self.store_lock()?;
        let Some(pending) = store.first_outbox()? else {
            return Ok(EngineResultFailureDisposition::Unmatched);
        };
        let op_seq = pending.id;
        let event_id = pending.event_id.clone();
        let matches_pending = body_op_seq == Some(op_seq)
            || header_op_seq == Some(op_seq)
            || body_event_id == Some(event_id.as_str());
        let has_identity =
            body_op_seq.is_some() || header_op_seq.is_some() || body_event_id.is_some();
        if has_identity && !matches_pending {
            return Ok(EngineResultFailureDisposition::Unmatched);
        }

        let short_error: String = error.chars().take(1_000).collect();
        let attempts = store
            .engine_failure(op_seq)?
            .map_or(1, |failure| failure.attempts + 1);
        let mut failure = EngineFailureRecord {
            attempts,
            last_error: short_error.clone(),
            failed_at: None,
        };
        if attempts < MAX_ENGINE_RESULT_ATTEMPTS {
            let mut pipe = redis::pipe();
            pipe.atomic();
            store.queue_engine_failure(&mut pipe, op_seq, &failure)?;
            execute_atomic(&mut store, pipe)?;
            return Ok(EngineResultFailureDisposition::Retry);
        }

        let rollback_index = snapshot
            .engine_state
            .as_ref()
            .filter(|state| {
                snapshot
                    .backtest_id
                    .zip(snapshot.dataset_sha256.as_deref())
                    .is_some_and(|(backtest_id, dataset_sha256)| {
                        engine_state_matches_identity(
                            state,
                            &backtest_id.to_string(),
                            dataset_sha256,
                        )
                    })
            })
            .and_then(engine_state_index)
            .unwrap_or(None);
        let mut persisted = store.app_state()?;
        ensure!(
            persisted.backtest_id == snapshot.backtest_id.map(|id| id.to_string())
                && persisted.dataset_sha256 == snapshot.dataset_sha256,
            "could not roll back cursor after engine result failure"
        );
        persisted.cursor_index = rollback_index;
        failure.failed_at = Some(unix_timestamp()?);
        let failed_request = pending
            .request_id
            .as_deref()
            .map(Uuid::parse_str)
            .transpose()
            .context("pending cursor event contains an invalid request_id")?;
        let request = if let Some(request_id) = failed_request {
            store.cursor_request(request_id)?.and_then(|mut request| {
                if request.event_id.as_deref() == Some(event_id.as_str())
                    && request.response_json.is_none()
                {
                    request.error_message = Some(format!(
                        "engine operation failed after {attempts} invalid results: {short_error}"
                    ));
                    Some((request_id, request))
                } else {
                    None
                }
            })
        } else {
            None
        };
        let mut pipe = redis::pipe();
        pipe.atomic();
        store.queue_app_state(&mut pipe, &persisted);
        store.queue_engine_failure(&mut pipe, op_seq, &failure)?;
        if let Some((request_id, request)) = request.as_ref() {
            store.queue_cursor_request(&mut pipe, *request_id, request)?;
        }
        store.queue_delete_outbox(&mut pipe, &pending);
        execute_atomic(&mut store, pipe)?;

        snapshot.index = rollback_index;
        drop(store);
        let sequence = self.update_sequence.fetch_add(1, Ordering::AcqRel) + 1;
        match self.build_update(&snapshot, sequence) {
            Ok(update) => {
                let _ = self.updates.send(update);
            }
            Err(error) => eprintln!("could not build Master WebSocket rollback update: {error:#}"),
        }
        self.operation_completed.notify_waiters();
        Ok(EngineResultFailureDisposition::Failed)
    }

    fn build_update(&self, snapshot: &Snapshot, sequence: u64) -> Result<MasterUpdate> {
        let status = snapshot.view();
        let mut indicator_values = Vec::new();
        let mut indicator_markers = Vec::new();
        let mut strategy_signals = Vec::new();

        if let (Some(backtest_id), Some(index)) = (snapshot.backtest_id, snapshot.index) {
            let mut store = self.store_lock()?;
            let to = index.saturating_add(1);
            indicator_values = store
                .indicator_values(backtest_id, index, to)?
                .into_iter()
                .map(|record| IndicatorValuePoint {
                    name: record.name,
                    timeframe: record.timeframe,
                    value: record.value,
                    completed_at_index: record.completed_at_index,
                })
                .collect();
            strategy_signals = store.strategy_signals(backtest_id, index, to)?;
            indicator_markers = store.indicator_markers(backtest_id, index, to)?;
        }

        Ok(MasterUpdate::Update {
            sequence,
            playing: self.playback_is_playing.load(Ordering::Acquire),
            playback_settings: self.playback_settings_snapshot(),
            status,
            engine_state: snapshot.engine_state.clone(),
            indicator_values,
            indicator_markers,
            strategy_signals,
            finish_progress: snapshot.finish_job.as_ref().map(|job| job.progress.clone()),
        })
    }

    fn playback_settings_snapshot(&self) -> PlaybackSettings {
        PlaybackSettings {
            playing: self.playback_is_playing.load(Ordering::Acquire),
            speed: self.playback_speed.load(Ordering::Acquire),
            batch_size: self.playback_batch_size.load(Ordering::Acquire),
            limit_view_updates: self.limit_view_updates.load(Ordering::Acquire),
        }
    }

    fn publish_playback_settings(&self, settings: PlaybackSettings) {
        let sequence = self.update_sequence.fetch_add(1, Ordering::AcqRel) + 1;
        let _ = self
            .updates
            .send(MasterUpdate::PlaybackSettings { sequence, settings });
    }

    fn engine_snapshot(&self, backtest_id: Uuid, index: usize) -> Result<Option<Value>> {
        self.store_lock()?.engine_snapshot(backtest_id, index)
    }

    fn ensure_no_pending_operation(&self) -> Result<()> {
        let pending = self.store_lock()?.has_pending_outbox()?;
        ensure!(
            !pending,
            "a cursor operation is already awaiting engine_state"
        );
        Ok(())
    }

    fn cursor_request(&self, request_id: Uuid, operation: &str) -> Result<Option<CursorRequest>> {
        let Some(request) = self.store_lock()?.cursor_request(request_id)? else {
            return Ok(None);
        };
        ensure!(
            request.operation == operation,
            "idempotency_key was already used for a different cursor operation"
        );
        Ok(Some(CursorRequest {
            event_id: request
                .event_id
                .as_deref()
                .map(Uuid::parse_str)
                .transpose()
                .context("cursor request contains an invalid event_id")?,
            response: request
                .response_json
                .as_deref()
                .map(serde_json::from_str)
                .transpose()
                .context("cursor request contains an invalid cached response")?,
            error: request.error_message,
        }))
    }

    fn persist_noop_request(
        &self,
        request_id: Uuid,
        operation: &str,
        response: &BacktestView,
    ) -> Result<()> {
        let mut store = self.store_lock()?;
        let request = CursorRequestRecord {
            operation: operation.to_string(),
            event_id: None,
            response_json: Some(serde_json::to_string(response)?),
            error_message: None,
        };
        let mut pipe = redis::pipe();
        pipe.atomic();
        store.queue_cursor_request(&mut pipe, request_id, &request)?;
        execute_atomic(&mut store, pipe)
    }

    async fn wait_for_cursor_request(
        &self,
        request_id: Uuid,
        operation: &str,
    ) -> Result<BacktestView> {
        tokio::time::timeout(ENGINE_WAIT_TIMEOUT, async {
            loop {
                let notified = self.operation_completed.notified();
                if let Some(request) = self.cursor_request(request_id, operation)? {
                    if let Some(error) = request.error {
                        bail!("{error}");
                    }
                    if let Some(response) = request.response {
                        return Ok::<BacktestView, anyhow::Error>(response);
                    }
                    ensure!(
                        request.event_id.is_some(),
                        "idempotency record has neither a result nor a pending event"
                    );
                } else {
                    bail!("cursor request disappeared while awaiting engine_state");
                }
                tokio::select! {
                    _ = notified => {},
                    _ = tokio::time::sleep(Duration::from_millis(250)) => {},
                }
            }
        })
        .await
        .context("timed out waiting for engine_state")?
    }

    fn store_lock(&self) -> Result<std::sync::MutexGuard<'_, RedisStore>> {
        self.store
            .lock()
            .map_err(|_| anyhow::anyhow!("Redis store mutex is poisoned"))
    }
}

fn activation_operation(symbol: &str, revision_id: &str) -> String {
    format!("create_backtest:{symbol}:{revision_id}")
}

fn playback_delay(speed: u8) -> Duration {
    if speed >= 100 {
        return Duration::ZERO;
    }

    let delay_nanos = u128::from(100 - speed) * Duration::from_secs(1).as_nanos() / 99;
    Duration::from_nanos(delay_nanos as u64)
}

fn index_distance(previous: Option<usize>, current: Option<usize>) -> usize {
    match (previous, current) {
        (None, Some(current)) => current.saturating_add(1),
        (Some(previous), Some(current)) => current.saturating_sub(previous),
        _ => 0,
    }
}

fn builtin_revision() -> String {
    "builtin".to_string()
}

fn validate_revision_id(value: &str) -> Result<String> {
    ensure!(
        value == "builtin"
            || (value.len() == 64
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())),
        "revision_id must be 'builtin' or a lowercase SHA-256 hash"
    );
    Ok(value.to_string())
}

fn recovery_cursor_operation(
    store: &mut RedisStore,
    snapshot: &Snapshot,
) -> Result<(CursorOperation, Option<Value>)> {
    let Some(target_index) = snapshot.index else {
        return Ok((CursorOperation::Reset, None));
    };
    let backtest_id = snapshot
        .backtest_id
        .context("ready state has no backtest_id")?;
    let backtest_id_string = backtest_id.to_string();
    let dataset_sha256 = snapshot
        .dataset_sha256
        .as_deref()
        .context("ready state has no dataset hash")?;

    let target_snapshot = store.engine_snapshot(backtest_id, target_index)?;
    if target_snapshot.as_ref().is_some_and(|state| {
        engine_state_matches(
            state,
            &backtest_id_string,
            dataset_sha256,
            Some(target_index),
        )
    }) {
        return Ok((CursorOperation::Restore, target_snapshot));
    }

    let Some(base_state) = snapshot.engine_state.clone() else {
        return Ok((CursorOperation::Replay, None));
    };
    if !engine_state_matches_identity(&base_state, &backtest_id_string, dataset_sha256) {
        return Ok((CursorOperation::Replay, None));
    }

    let Some(base_index) = engine_state_index(&base_state) else {
        return Ok((CursorOperation::Replay, None));
    };
    if base_index == Some(target_index) {
        return Ok((CursorOperation::Restore, Some(base_state)));
    }

    let next_index = base_index.map_or(Some(0), |index| index.checked_add(1));
    if next_index == Some(target_index) {
        return Ok((CursorOperation::Advance, Some(base_state)));
    }

    Ok((CursorOperation::Replay, None))
}

fn engine_state_matches(
    state: &Value,
    backtest_id: &str,
    dataset_sha256: &str,
    index: Option<usize>,
) -> bool {
    engine_state_matches_identity(state, backtest_id, dataset_sha256)
        && engine_state_index(state) == Some(index)
}

fn ensure_supported_engine_state_version(state: &Value) -> Result<()> {
    ensure!(
        state.get("schema_version").and_then(Value::as_u64) == Some(ENGINE_STATE_SCHEMA_VERSION),
        "unsupported engine_state schema_version"
    );
    ensure!(
        state
            .get("engine_semantics_version")
            .and_then(Value::as_u64)
            == Some(ENGINE_SEMANTICS_VERSION),
        "unsupported engine semantics version"
    );
    Ok(())
}

fn engine_state_matches_identity(state: &Value, backtest_id: &str, dataset_sha256: &str) -> bool {
    state
        .get("backtest_id")
        .and_then(Value::as_str)
        .is_some_and(|value| value == backtest_id)
        && state
            .get("dataset_sha256")
            .and_then(Value::as_str)
            .is_some_and(|value| value == dataset_sha256)
}

fn engine_state_index(state: &Value) -> Option<Option<usize>> {
    match state.get("cursor_index")? {
        Value::Null => Some(None),
        Value::Number(index) => index
            .as_u64()
            .and_then(|index| usize::try_from(index).ok())
            .map(Some),
        _ => None,
    }
}

fn parse_execution_records(
    intents: &[Value],
    from_index: Option<usize>,
    through_index: usize,
) -> Result<Vec<ExecutionRecord>> {
    let mut event_ids = HashSet::with_capacity(intents.len());
    let mut order_by_index = HashMap::<usize, usize>::new();
    intents
        .iter()
        .map(|intent| {
            let event_id = intent
                .get("eventId")
                .and_then(Value::as_str)
                .context("execution intent is missing its eventId")?;
            ensure!(
                !event_id.trim().is_empty() && event_id.len() <= 512,
                "execution intent eventId is empty or too long"
            );
            ensure!(
                event_ids.insert(event_id.to_string()),
                "engine result contains duplicate execution intent eventIds"
            );
            ensure!(
                intent.get("type").and_then(Value::as_str) == Some("fill"),
                "execution intent type must be fill"
            );
            let payload = intent
                .get("payload")
                .filter(|payload| payload.is_object())
                .context("execution intent is missing its payload")?;
            for field in ["signalId", "strategy", "timeframe", "symbol"] {
                let value = payload
                    .get(field)
                    .and_then(Value::as_str)
                    .with_context(|| format!("execution payload is missing {field}"))?;
                ensure!(
                    !value.trim().is_empty(),
                    "execution payload {field} is empty"
                );
            }
            let action = payload
                .get("action")
                .and_then(Value::as_str)
                .context("execution payload is missing action")?;
            ensure!(
                action == "buy" || action == "sell",
                "execution payload action must be buy or sell"
            );
            if let Some(position_side) = payload.get("positionSide") {
                let position_side = position_side
                    .as_str()
                    .context("execution payload has an invalid positionSide")?;
                let effect = payload
                    .get("effect")
                    .and_then(Value::as_str)
                    .context("execution payload is missing effect")?;
                ensure!(
                    position_side == "long" || position_side == "short",
                    "execution payload positionSide must be long or short"
                );
                ensure!(
                    matches!(effect, "open" | "add" | "reduce" | "close"),
                    "execution payload effect is invalid"
                );
                let expected_action = match (position_side, effect) {
                    ("long", "open" | "add") | ("short", "reduce" | "close") => "buy",
                    ("short", "open" | "add") | ("long", "reduce" | "close") => "sell",
                    _ => unreachable!("position side and effect were validated"),
                };
                ensure!(
                    action == expected_action,
                    "execution payload action conflicts with its position action"
                );
            } else {
                ensure!(
                    payload.get("effect").is_none(),
                    "execution payload effect requires positionSide"
                );
            }
            if let Some(order_id) = payload.get("orderId") {
                let order_id = order_id
                    .as_str()
                    .context("execution payload has an invalid orderId")?;
                ensure!(
                    !order_id.trim().is_empty() && order_id.len() <= 512,
                    "execution payload orderId is empty or too long"
                );
            }
            if let Some(reason) = payload.get("reason") {
                ensure!(
                    matches!(reason.as_str(), Some("stop-loss" | "margin-liquidation")),
                    "execution payload reason is invalid"
                );
            }
            let index = payload
                .get("index")
                .and_then(Value::as_u64)
                .context("execution payload has an invalid index")?;
            let index = usize::try_from(index)?;
            let order = order_by_index.entry(index).or_default();
            let stable_id = format!("{index}:{order}:{action}");
            let order = *order;
            *order_by_index
                .get_mut(&index)
                .expect("index order was inserted") += 1;
            ensure!(
                index <= through_index && from_index.is_none_or(|from_index| index >= from_index),
                "execution payload index is outside the processed range"
            );
            for field in [
                "timestamp",
                "price",
                "quantity",
                "cash",
                "equity",
                "realizedPnl",
                "unrealizedPnl",
            ] {
                let value = payload
                    .get(field)
                    .and_then(Value::as_f64)
                    .with_context(|| format!("execution payload has an invalid {field}"))?;
                ensure!(value.is_finite(), "execution payload {field} is not finite");
            }
            for field in ["availableCash", "reservedCollateral"] {
                if let Some(value) = payload.get(field) {
                    let value = value
                        .as_f64()
                        .with_context(|| format!("execution payload has an invalid {field}"))?;
                    ensure!(value.is_finite(), "execution payload {field} is not finite");
                    if field == "reservedCollateral" {
                        ensure!(
                            value >= 0.0,
                            "execution payload reservedCollateral cannot be negative"
                        );
                    }
                }
            }
            for field in ["tradePnl", "positionQuantity", "entryPrice"] {
                let value = payload
                    .get(field)
                    .with_context(|| format!("execution payload is missing {field}"))?;
                if !value.is_null() {
                    let value = value
                        .as_f64()
                        .with_context(|| format!("execution payload has an invalid {field}"))?;
                    ensure!(value.is_finite(), "execution payload {field} is not finite");
                }
            }
            Ok(ExecutionRecord {
                id: stable_id,
                index,
                order,
                payload: intent.clone(),
            })
        })
        .collect()
}

fn parse_portfolio_snapshot_records(
    snapshots: &[Value],
    from_index: Option<usize>,
    through_index: usize,
) -> Result<Vec<(usize, Value)>> {
    ensure!(
        snapshots.len() <= PROCESSING_CHUNK_PORTFOLIO_SNAPSHOT_LIMIT,
        "Runner chunk contains too many portfolio snapshots"
    );
    let mut previous_index = None;
    snapshots
        .iter()
        .map(|snapshot| {
            let index = snapshot
                .get("index")
                .and_then(Value::as_u64)
                .context("portfolio snapshot has an invalid index")?;
            let index = usize::try_from(index)?;
            ensure!(
                index <= through_index && from_index.is_none_or(|from| index >= from),
                "portfolio snapshot index is outside the processed range"
            );
            ensure!(
                previous_index.is_none_or(|previous| index > previous),
                "portfolio snapshots must be ordered by unique indices"
            );
            previous_index = Some(index);

            let portfolio = snapshot
                .get("portfolio")
                .filter(|portfolio| portfolio.is_object())
                .context("portfolio snapshot is missing its portfolio state")?;
            ensure!(
                portfolio.get("version").and_then(Value::as_u64) == Some(1)
                    && portfolio.get("longLots").is_some_and(Value::is_array)
                    && portfolio.get("shortLots").is_some_and(Value::is_array),
                "portfolio snapshot has an unsupported state"
            );
            for field in ["initialCash", "cash", "reservedCollateral", "realizedPnl"] {
                let value = portfolio
                    .get(field)
                    .and_then(Value::as_f64)
                    .with_context(|| format!("portfolio snapshot has an invalid {field}"))?;
                ensure!(
                    value.is_finite(),
                    "portfolio snapshot {field} is not finite"
                );
            }
            ensure!(
                portfolio
                    .get("reservedCollateral")
                    .and_then(Value::as_f64)
                    .is_some_and(|value| value >= 0.0),
                "portfolio snapshot collateral cannot be negative"
            );
            let closed_trades = portfolio
                .get("closedTrades")
                .and_then(Value::as_u64)
                .context("portfolio snapshot has an invalid closedTrades count")?;
            let _ = usize::try_from(closed_trades)?;
            let long_lots = portfolio["longLots"]
                .as_array()
                .context("portfolio snapshot has invalid longLots")?;
            let short_lots = portfolio["shortLots"]
                .as_array()
                .context("portfolio snapshot has invalid shortLots")?;
            ensure!(
                long_lots.len() + short_lots.len() <= 200,
                "portfolio snapshot contains too many lots"
            );
            Ok((index, portfolio.clone()))
        })
        .collect()
}

fn replace_pending_cursor_event(
    store: &mut RedisStore,
    view: &BacktestView,
    operation: CursorOperation,
    base_state: Option<Value>,
    request_id: Option<Uuid>,
) -> Result<()> {
    let old_rows = store.all_outbox()?;
    let row = create_cursor_event(store, view, operation, base_state, Vec::new(), request_id)?;
    let mut pipe = redis::pipe();
    pipe.atomic();
    for old_row in &old_rows {
        store.queue_delete_outbox(&mut pipe, old_row);
    }
    store.queue_outbox(&mut pipe, &row)?;
    if let Some(request_id) = request_id {
        let mut request = store
            .cursor_request(request_id)?
            .context("cursor idempotency record is missing during recovery")?;
        ensure!(
            request.response_json.is_none(),
            "could not relink a completed cursor idempotency record"
        );
        request.event_id = Some(row.event_id);
        store.queue_cursor_request(&mut pipe, request_id, &request)?;
    }
    execute_atomic(store, pipe)
}

fn create_cursor_event(
    store: &mut RedisStore,
    state: &BacktestView,
    operation: CursorOperation,
    base_engine_state: Option<Value>,
    candles: Vec<IndexedCandle>,
    request_id: Option<Uuid>,
) -> Result<OutboxRecord> {
    let event_id = Uuid::new_v4();
    let op_seq = store.reserve_outbox_id()?;
    let event = CursorEvent {
        schema_version: 3,
        event_id,
        op_seq,
        event_type: "cursor.changed".to_string(),
        operation,
        state: state.clone(),
        candles,
        base_engine_state,
    };
    Ok(OutboxRecord {
        id: op_seq,
        event_id: event_id.to_string(),
        payload: serde_json::to_vec(&event)?,
        published_at: None,
        request_id: request_id.map(|id| id.to_string()),
    })
}

fn app_state_record(snapshot: &Snapshot, engine_state: Option<String>) -> Result<AppStateRecord> {
    Ok(AppStateRecord {
        status: snapshot.status.as_str().to_string(),
        symbol: snapshot.symbol.clone(),
        dataset_size: snapshot.candles.len(),
        cursor_index: snapshot.index,
        dataset_sha256: snapshot.dataset_sha256.clone(),
        backtest_id: snapshot.backtest_id.map(|id| id.to_string()),
        engine_state,
        finish_job: snapshot
            .finish_job
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?,
        replay_job: snapshot
            .replay_job
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?,
        revision_id: validate_revision_id(&snapshot.revision_id)?,
    })
}

struct RunnerOutputRecords {
    indicators: Vec<IndicatorRecord>,
    indicator_markers: Vec<IndicatorMarkerRecord>,
    signals: Vec<SignalRecord>,
    executions: Vec<ExecutionRecord>,
}

fn parse_indicator_marker_records(
    markers: &[Value],
    from_index: Option<usize>,
    through_index: usize,
) -> Result<Vec<IndicatorMarkerRecord>> {
    let mut ids = HashSet::with_capacity(markers.len());
    let mut records = Vec::with_capacity(markers.len());
    for marker in markers {
        let id = marker
            .get("id")
            .and_then(Value::as_str)
            .context("indicator marker is missing its id")?;
        let name = marker
            .get("name")
            .and_then(Value::as_str)
            .context("indicator marker is missing its name")?;
        let timeframe = marker
            .get("timeframe")
            .and_then(Value::as_str)
            .context("indicator marker is missing its timeframe")?;
        let completed_at_index = marker
            .get("completedAtIndex")
            .and_then(Value::as_u64)
            .context("indicator marker has an invalid completedAtIndex")?;
        let position = marker
            .get("position")
            .and_then(Value::as_str)
            .context("indicator marker is missing its position")?;
        let shape = marker
            .get("shape")
            .and_then(Value::as_str)
            .context("indicator marker is missing its shape")?;
        let color = marker
            .get("color")
            .and_then(Value::as_str)
            .context("indicator marker is missing its color")?;
        ensure!(
            !id.trim().is_empty() && id.len() <= 512,
            "indicator marker id is empty or too long"
        );
        ensure!(
            !name.trim().is_empty() && name.len() <= 128,
            "indicator marker name is empty or too long"
        );
        ensure!(
            !timeframe.trim().is_empty() && timeframe.len() <= 32,
            "indicator marker timeframe is empty or too long"
        );
        ensure!(ids.insert(id), "indicator marker ids must be unique");
        let completed_at_index = usize::try_from(completed_at_index)?;
        ensure!(
            completed_at_index <= through_index
                && from_index.is_none_or(|from| completed_at_index >= from),
            "indicator marker points outside the current chunk"
        );
        ensure!(
            matches!(position, "aboveBar" | "belowBar" | "atPrice"),
            "indicator marker has an invalid position"
        );
        ensure!(
            matches!(shape, "arrowUp" | "arrowDown" | "circle" | "diamond"),
            "indicator marker has an invalid shape"
        );
        ensure!(
            !color.trim().is_empty() && color.len() <= 128,
            "indicator marker color is empty or too long"
        );
        if let Some(label) = marker.get("label") {
            ensure!(
                label.as_str().is_some_and(|label| label.len() <= 128),
                "indicator marker label is invalid"
            );
        }
        if let Some(variant) = marker.get("variant") {
            ensure!(
                matches!(variant.as_str(), Some("filled" | "outline")),
                "indicator marker has an invalid variant"
            );
        }
        let price = marker.get("price");
        if let Some(price) = price {
            let price = price
                .as_f64()
                .context("indicator marker price must be finite")?;
            ensure!(price.is_finite(), "indicator marker price must be finite");
        }
        ensure!(
            position != "atPrice" || price.and_then(Value::as_f64).is_some_and(f64::is_finite),
            "price-positioned indicator markers require a finite price"
        );
        if let Some(offset) = marker.get("offset") {
            let offset = offset
                .as_f64()
                .context("indicator marker offset must be finite")?;
            ensure!(
                offset.is_finite() && offset.abs() <= 1_000.0,
                "indicator marker offset is outside the allowed range"
            );
        }

        records.push(IndicatorMarkerRecord {
            id: id.to_string(),
            name: name.to_string(),
            timeframe: timeframe.to_string(),
            completed_at_index,
            payload: marker.clone(),
        });
    }
    Ok(records)
}

fn parse_runner_output_records(
    from_index: usize,
    through_index: usize,
    indicator_values: &[Value],
    indicator_markers: &[Value],
    strategy_signals: &[Value],
    execution_intents: &[Value],
) -> Result<RunnerOutputRecords> {
    ensure!(
        indicator_values.len() <= PROCESSING_CHUNK_INDICATOR_LIMIT,
        "Runner chunk contains too many indicator values"
    );
    ensure!(
        indicator_markers.len() <= PROCESSING_CHUNK_MARKER_LIMIT,
        "Runner chunk contains too many indicator markers"
    );
    ensure!(
        strategy_signals.len() <= PROCESSING_CHUNK_SIGNAL_LIMIT,
        "Runner chunk contains too many strategy signals"
    );
    ensure!(
        execution_intents.len() <= PROCESSING_CHUNK_EXECUTION_LIMIT,
        "Runner chunk contains too many execution intents"
    );

    let mut indicators = Vec::with_capacity(indicator_values.len());
    for value in indicator_values {
        let name = value
            .get("name")
            .and_then(Value::as_str)
            .context("indicator output is missing its name")?;
        let timeframe = value
            .get("timeframe")
            .and_then(Value::as_str)
            .context("indicator output is missing its timeframe")?;
        let completed_at_index = value
            .get("completedAtIndex")
            .and_then(Value::as_u64)
            .context("indicator output has an invalid completedAtIndex")?;
        ensure!(
            !name.trim().is_empty() && name.len() <= 128,
            "indicator output name is empty or too long"
        );
        ensure!(timeframe.len() <= 32, "indicator timeframe is too long");
        let completed_at_index = usize::try_from(completed_at_index)?;
        ensure!(
            (from_index..=through_index).contains(&completed_at_index),
            "indicator output points outside the current Runner chunk"
        );
        let value = match value.get("value") {
            Some(Value::Null) => None,
            Some(number) => {
                let number = number
                    .as_f64()
                    .context("indicator output value must be numeric or null")?;
                ensure!(number.is_finite(), "indicator output value is not finite");
                Some(number)
            }
            None => bail!("indicator output is missing its value"),
        };
        indicators.push(IndicatorRecord {
            name: name.to_string(),
            timeframe: timeframe.to_string(),
            value,
            completed_at_index,
        });
    }
    let indicator_markers =
        parse_indicator_marker_records(indicator_markers, Some(from_index), through_index)?;

    let mut signals = Vec::with_capacity(strategy_signals.len());
    for signal in strategy_signals {
        let signal_id = signal
            .get("id")
            .and_then(Value::as_str)
            .context("strategy signal is missing its id")?;
        let strategy = signal
            .get("strategy")
            .and_then(Value::as_str)
            .context("strategy signal is missing its strategy name")?;
        let action = signal
            .get("action")
            .and_then(Value::as_str)
            .context("strategy signal is missing its action")?;
        let timeframe = signal
            .get("timeframe")
            .and_then(Value::as_str)
            .context("strategy signal is missing its timeframe")?;
        let completed_at_index = signal
            .get("completedAtIndex")
            .and_then(Value::as_u64)
            .context("strategy signal has an invalid completedAtIndex")?;
        ensure!(
            !signal_id.trim().is_empty() && signal_id.len() <= 256,
            "strategy signal id is empty or too long"
        );
        ensure!(
            !strategy.trim().is_empty() && strategy.len() <= 128,
            "strategy signal name is empty or too long"
        );
        ensure!(
            !timeframe.trim().is_empty() && timeframe.len() <= 32,
            "strategy signal timeframe is empty or too long"
        );
        ensure!(
            action == "buy" || action == "sell",
            "strategy signal action must be buy or sell"
        );
        let completed_at_index = usize::try_from(completed_at_index)?;
        ensure!(
            completed_at_index <= through_index,
            "strategy signal points beyond the current Runner chunk"
        );
        for field in ["fastValue", "slowValue"] {
            let number = signal
                .get(field)
                .and_then(Value::as_f64)
                .with_context(|| format!("strategy signal has an invalid {field}"))?;
            ensure!(number.is_finite(), "strategy signal {field} is not finite");
        }
        signals.push(SignalRecord {
            id: signal_id.to_string(),
            completed_at_index,
            payload: signal.clone(),
        });
    }

    let executions = parse_execution_records(execution_intents, Some(from_index), through_index)?;
    Ok(RunnerOutputRecords {
        indicators,
        indicator_markers,
        signals,
        executions,
    })
}

fn unix_timestamp() -> Result<i64> {
    Ok(i64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .context("system clock is before UNIX epoch")?
            .as_secs(),
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temporary_redis_prefix() -> String {
        format!("test:backtest:master:{}", Uuid::new_v4())
    }

    fn test_redis_url() -> String {
        env::var("TEST_REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/".to_string())
    }

    fn open_test_state(prefix: String) -> AppState {
        AppState::open_at(&test_redis_url(), prefix).unwrap()
    }

    fn clear_test_prefix(prefix: &str) {
        RedisStore::open(&test_redis_url(), prefix.to_string())
            .unwrap()
            .clear()
            .unwrap();
    }

    fn fake_engine_state(backtest_id: Option<String>, cursor_index: Option<usize>) -> Value {
        serde_json::json!({
            "schema_version": ENGINE_STATE_SCHEMA_VERSION,
            "engine_semantics_version": ENGINE_SEMANTICS_VERSION,
            "backtest_id": backtest_id,
            "revision_id": "builtin",
            "cursor_index": cursor_index,
            "dataset_sha256": "test-dataset",
            "config_hash": "test-config",
            "aggregator": {},
            "indicator": {},
            "executor": fake_executor_state(cursor_index)
        })
    }

    fn fake_executor_state(cursor_index: Option<usize>) -> Value {
        let empty = serde_json::json!({
            "version": 2,
            "initialCash": 10_000.0,
            "cash": 10_000.0,
            "lots": [],
            "pendingOrders": [],
            "realizedPnl": 0.0,
            "closedTrades": 0,
        });
        match cursor_index {
            Some(0) => serde_json::json!({
                "version": 2,
                "initialCash": 10_000.0,
                "cash": 7_500.0,
                "lots": [{
                    "id": "entry-0",
                    "quantity": 25.0,
                    "entryPrice": 100.0,
                    "stopLossPrice": null,
                    "entryIndex": 0,
                    "entryTimestamp": 0,
                    "signalId": "entry-0",
                    "strategy": "rewind-test",
                    "timeframe": "1m",
                }],
                "pendingOrders": [{
                    "id": "order:0:rewind-test:entry-1",
                    "signalId": "entry-1",
                    "strategy": "rewind-test",
                    "side": "buy",
                    "effect": "add",
                    "type": "limit",
                    "timeframe": "1m",
                    "price": 95.0,
                    "createdIndex": 0,
                    "createdTimestamp": 0,
                    "cashFraction": 0.25,
                }],
                "realizedPnl": 0.0,
                "closedTrades": 0,
            }),
            Some(1) => serde_json::json!({
                "version": 2,
                "initialCash": 10_000.0,
                "cash": 6_525.0,
                "lots": [
                    {
                        "id": "entry-0",
                        "quantity": 25.0,
                        "entryPrice": 100.0,
                        "stopLossPrice": null,
                        "entryIndex": 0,
                        "entryTimestamp": 0,
                        "signalId": "entry-0",
                        "strategy": "rewind-test",
                        "timeframe": "1m",
                    },
                    {
                        "id": "entry-1",
                        "quantity": 5.0,
                        "entryPrice": 95.0,
                        "stopLossPrice": null,
                        "entryIndex": 1,
                        "entryTimestamp": 60_000,
                        "signalId": "entry-1",
                        "strategy": "rewind-test",
                        "timeframe": "1m",
                    },
                    {
                        "id": "entry-2",
                        "quantity": 5.0,
                        "entryPrice": 100.0,
                        "stopLossPrice": null,
                        "entryIndex": 1,
                        "entryTimestamp": 60_000,
                        "signalId": "entry-2",
                        "strategy": "rewind-test",
                        "timeframe": "1m",
                    },
                ],
                "pendingOrders": [{
                    "id": "order:1:rewind-test:entry-2",
                    "signalId": "entry-2",
                    "strategy": "rewind-test",
                    "side": "buy",
                    "effect": "add",
                    "type": "limit",
                    "timeframe": "1m",
                    "price": 90.0,
                    "createdIndex": 1,
                    "createdTimestamp": 60_000,
                    "cashFraction": 0.25,
                }],
                "realizedPnl": 0.0,
                "closedTrades": 0,
            }),
            _ => empty,
        }
    }

    #[test]
    fn indicator_marker_records_require_valid_chart_anchors() {
        let marker = serde_json::json!({
            "id": "indicator:entry:1m:2:0",
            "name": "entry",
            "timeframe": "1m",
            "completedAtIndex": 2,
            "position": "atPrice",
            "price": 100.5,
            "shape": "arrowUp",
            "color": "#089981"
        });
        let parsed = parse_indicator_marker_records(&[marker.clone()], Some(1), 3).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].payload, marker);

        let invalid = serde_json::json!({
            "id": "indicator:entry:1m:2:0",
            "name": "entry",
            "timeframe": "1m",
            "completedAtIndex": 2,
            "position": "atPrice",
            "shape": "arrowUp",
            "color": "#089981"
        });
        assert!(parse_indicator_marker_records(&[invalid], None, 3).is_err());
        assert!(parse_indicator_marker_records(&[marker], Some(3), 4).is_err());
    }

    #[test]
    fn execution_records_preserve_and_validate_short_fill_context() {
        let short_entry = serde_json::json!({
            "eventId": "short-entry",
            "type": "fill",
            "payload": {
                "orderId": "order:0:short-test:entry",
                "signalId": "entry",
                "strategy": "short-test",
                "action": "sell",
                "positionSide": "short",
                "effect": "open",
                "timeframe": "1m",
                "symbol": "TEST",
                "index": 0,
                "timestamp": 1_700_000_000_000_i64,
                "price": 100.0,
                "quantity": 10.0,
                "cash": 11_000.0,
                "availableCash": 9_500.0,
                "reservedCollateral": 1_500.0,
                "equity": 10_000.0,
                "realizedPnl": 0.0,
                "tradePnl": null,
                "unrealizedPnl": 0.0,
                "positionQuantity": -10.0,
                "entryPrice": 100.0
            }
        });
        let short_cover = serde_json::json!({
            "eventId": "short-cover",
            "type": "fill",
            "payload": {
                "orderId": "order:1:short-test:cover",
                "signalId": "cover",
                "strategy": "short-test",
                "action": "buy",
                "positionSide": "short",
                "effect": "close",
                "timeframe": "1m",
                "symbol": "TEST",
                "index": 1,
                "timestamp": 1_700_000_060_000_i64,
                "price": 90.0,
                "quantity": 10.0,
                "cash": 10_100.0,
                "availableCash": 10_100.0,
                "reservedCollateral": 0.0,
                "equity": 10_100.0,
                "realizedPnl": 100.0,
                "tradePnl": 100.0,
                "unrealizedPnl": 0.0,
                "positionQuantity": null,
                "entryPrice": null
            }
        });
        let parsed =
            parse_execution_records(&[short_entry.clone(), short_cover.clone()], Some(0), 1)
                .unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].payload, short_entry);
        assert_eq!(parsed[1].payload, short_cover);

        let mut inconsistent = short_entry;
        inconsistent["payload"]["action"] = serde_json::json!("buy");
        assert!(parse_execution_records(&[inconsistent], Some(0), 0).is_err());
    }

    #[test]
    fn portfolio_snapshot_records_are_ordered_and_bound_to_the_runner_chunk() {
        let portfolio = serde_json::json!({
            "version": 1,
            "initialCash": 10_000.0,
            "cash": 10_000.0,
            "reservedCollateral": 0.0,
            "longLots": [],
            "shortLots": [],
            "realizedPnl": 0.0,
            "closedTrades": 0
        });
        let snapshots = vec![
            serde_json::json!({"index": 2, "portfolio": portfolio.clone()}),
            serde_json::json!({"index": 5, "portfolio": portfolio}),
        ];

        let parsed = parse_portfolio_snapshot_records(&snapshots, Some(1), 5).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].0, 2);
        assert_eq!(parsed[1].0, 5);
        assert!(parse_portfolio_snapshot_records(&snapshots, Some(3), 5).is_err());

        let out_of_order = vec![snapshots[1].clone(), snapshots[0].clone()];
        assert!(parse_portfolio_snapshot_records(&out_of_order, None, 5).is_err());
    }

    #[test]
    fn portfolio_history_uses_the_last_checkpoint_at_or_before_the_cursor() {
        let prefix = temporary_redis_prefix();
        let backtest_id = Uuid::new_v4();
        let mut store = RedisStore::open(&test_redis_url(), prefix.clone()).unwrap();
        let open_portfolio = serde_json::json!({
            "version": 1,
            "initialCash": 10_000.0,
            "cash": 7_500.0,
            "reservedCollateral": 0.0,
            "longLots": [{
                "id": "entry-99",
                "quantity": 25.0,
                "entryPrice": 100.0,
                "stopLossPrice": null,
                "entryIndex": 99,
                "entryTimestamp": 5_940_000,
                "signalId": "entry-99",
                "strategy": "test",
                "timeframe": "1m",
                "reservedCollateral": 0.0
            }],
            "shortLots": [],
            "realizedPnl": 0.0,
            "closedTrades": 0
        });
        let closed_portfolio = serde_json::json!({
            "version": 1,
            "initialCash": 10_000.0,
            "cash": 10_025.0,
            "reservedCollateral": 0.0,
            "longLots": [],
            "shortLots": [],
            "realizedPnl": 25.0,
            "closedTrades": 1
        });

        let mut pipe = redis::pipe();
        pipe.atomic();
        store
            .queue_portfolio_snapshot(&mut pipe, backtest_id, 99, &open_portfolio)
            .unwrap();
        store
            .queue_portfolio_snapshot(&mut pipe, backtest_id, 100, &closed_portfolio)
            .unwrap();
        execute_atomic(&mut store, pipe).unwrap();

        let at_99 = store
            .portfolio_snapshot_at_or_before(backtest_id, 99)
            .unwrap()
            .unwrap();
        assert_eq!(at_99.0, 99);
        assert_eq!(at_99.1["longLots"].as_array().unwrap().len(), 1);
        let at_100 = store
            .portfolio_snapshot_at_or_before(backtest_id, 100)
            .unwrap()
            .unwrap();
        assert_eq!(at_100.0, 100);
        assert!(at_100.1["longLots"].as_array().unwrap().is_empty());
        assert_eq!(at_100.1["closedTrades"], 1);

        let mut pipe = redis::pipe();
        pipe.atomic();
        store
            .queue_truncate_backtest_after(&mut pipe, backtest_id, Some(99))
            .unwrap();
        execute_atomic(&mut store, pipe).unwrap();
        let after_rewind = store
            .portfolio_snapshot_at_or_before(backtest_id, 100)
            .unwrap()
            .unwrap();
        assert_eq!(after_rewind.0, 99);
        assert_eq!(after_rewind.1["longLots"].as_array().unwrap().len(), 1);

        store.clear().unwrap();
    }

    #[tokio::test]
    async fn cursor_replay_runner_stops_at_its_exact_target_and_blocks_navigation() {
        let prefix = temporary_redis_prefix();
        let state = open_test_state(prefix.clone());
        let backtest_id = Uuid::new_v4();
        let candles = Arc::new(
            (0..4)
                .map(|index| Candle {
                    timestamp: index * 60_000,
                    open: 10.0,
                    high: 12.0,
                    low: 9.0,
                    close: 11.0,
                    volume: 1.0,
                })
                .collect::<Vec<_>>(),
        );
        let initial_engine_state = fake_engine_state(Some(backtest_id.to_string()), None);
        let snapshot = Snapshot {
            status: BacktestStatus::Ready,
            backtest_id: Some(backtest_id),
            revision_id: builtin_revision(),
            symbol: Some("TEST".to_string()),
            candles,
            dataset_sha256: Some("test-dataset".to_string()),
            index: None,
            engine_state: Some(initial_engine_state.clone()),
            finish_job: None,
            replay_job: None,
        };
        {
            let mut store = state.store_lock().unwrap();
            let persisted = app_state_record(
                &snapshot,
                Some(serde_json::to_string(&initial_engine_state).unwrap()),
            )
            .unwrap();
            let mut pipe = redis::pipe();
            pipe.atomic();
            store.queue_app_state(&mut pipe, &persisted);
            execute_atomic(&mut store, pipe).unwrap();
        }
        *state.snapshot.lock().await = snapshot;

        let progress = state.start_replay_to(Uuid::new_v4(), 2).await.unwrap();
        assert_eq!(progress.status, ReplayStatus::Queued);
        assert_eq!(progress.target_index, 2);

        let mut claimed = state.claim_replay_job().await.unwrap().unwrap();
        assert_eq!(claimed.target_index, 2);
        assert_eq!(claimed.cursor_index, None);
        assert!(state.claim_replay_job().await.unwrap().is_none());
        state
            .heartbeat_replay_runner(claimed.replay_id, claimed.claim_token)
            .await
            .unwrap();
        let stale_claim_token = claimed.claim_token;
        {
            let mut leases = state.runner_leases.lock().unwrap();
            leases.replay.as_mut().unwrap().expires_at = Instant::now() - Duration::from_secs(1);
        }
        claimed = state.claim_replay_job().await.unwrap().unwrap();
        assert_ne!(claimed.claim_token, stale_claim_token);
        assert!(
            state
                .heartbeat_replay_runner(claimed.replay_id, stale_claim_token)
                .await
                .is_err()
        );
        assert!(
            state
                .navigate_next(Uuid::new_v4())
                .await
                .unwrap_err()
                .to_string()
                .contains("cursor replay is running")
        );

        let final_engine_state = fake_engine_state(Some(backtest_id.to_string()), Some(2));
        let replay_request = ReplayRunnerProgressRequest {
            replay_id: claimed.replay_id,
            claim_token: claimed.claim_token,
            from_index: 0,
            through_index: 2,
            engine_state: final_engine_state,
            indicator_values: Vec::new(),
            indicator_markers: Vec::new(),
            strategy_signals: Vec::new(),
            execution_intents: Vec::new(),
            portfolio_snapshots: Vec::new(),
        };
        let should_continue = state
            .apply_replay_runner_progress(replay_request.clone())
            .await
            .unwrap();
        assert!(!should_continue);
        assert!(
            !state
                .apply_replay_runner_progress(replay_request)
                .await
                .unwrap()
        );

        let finished = state.replay_progress(claimed.replay_id).await.unwrap();
        assert_eq!(finished.status, ReplayStatus::Completed);
        assert_eq!(finished.processed_index, Some(2));
        assert_eq!(state.view().await.index, Some(2));
        assert!(
            state.portfolio_at_cursor(backtest_id, 3).await.is_err(),
            "Master must not serve portfolio state beyond its confirmed cursor"
        );

        let next_replay = state.start_replay_to(Uuid::new_v4(), 3).await.unwrap();
        let next_job = state.claim_replay_job().await.unwrap().unwrap();
        let cancelled = state.cancel_replay(next_replay.replay_id).await.unwrap();
        assert_eq!(cancelled.status, ReplayStatus::Cancelled);
        assert!(
            state
                .apply_replay_runner_progress(ReplayRunnerProgressRequest {
                    replay_id: next_job.replay_id,
                    claim_token: next_job.claim_token,
                    from_index: 3,
                    through_index: 3,
                    engine_state: fake_engine_state(Some(backtest_id.to_string()), Some(3)),
                    indicator_values: Vec::new(),
                    indicator_markers: Vec::new(),
                    strategy_signals: Vec::new(),
                    execution_intents: Vec::new(),
                    portfolio_snapshots: Vec::new(),
                })
                .await
                .is_err()
        );
        assert_eq!(state.view().await.index, Some(2));

        drop(state);
        clear_test_prefix(&prefix);
    }

    #[test]
    fn playback_delay_scales_with_speed_per_iteration() {
        assert_eq!(playback_delay(1), Duration::from_secs(1));
        assert_eq!(playback_delay(50), Duration::from_nanos(505_050_505));
        assert_eq!(playback_delay(99), Duration::from_nanos(10_101_010));
        assert_eq!(playback_delay(100), Duration::ZERO);
    }

    #[test]
    fn index_distance_counts_new_candles() {
        assert_eq!(index_distance(None, Some(999)), 1_000);
        assert_eq!(index_distance(Some(999), Some(1_499)), 500);
        assert_eq!(index_distance(Some(999), Some(999)), 0);
    }

    #[tokio::test]
    async fn chart_bars_page_aggregates_source_pages_and_checks_backtest_identity() {
        let prefix = temporary_redis_prefix();
        let state = open_test_state(prefix.clone());
        let backtest_id = Uuid::new_v4();
        let dataset_sha256 = "chart-test-dataset".to_string();
        let candles = vec![
            Candle {
                timestamp: 0,
                open: 10.0,
                high: 12.0,
                low: 9.0,
                close: 11.0,
                volume: 2.0,
            },
            Candle {
                timestamp: 60_000,
                open: 11.0,
                high: 13.0,
                low: 10.0,
                close: 12.0,
                volume: 3.0,
            },
            Candle {
                timestamp: 120_000,
                open: 12.0,
                high: 14.0,
                low: 11.0,
                close: 13.0,
                volume: 5.0,
            },
            Candle {
                timestamp: 180_000,
                open: 13.0,
                high: 15.0,
                low: 12.0,
                close: 14.0,
                volume: 7.0,
            },
        ];
        *state.snapshot.lock().await = Snapshot {
            status: BacktestStatus::Ready,
            backtest_id: Some(backtest_id),
            revision_id: builtin_revision(),
            symbol: Some("TEST".to_string()),
            candles: Arc::new(candles),
            dataset_sha256: Some(dataset_sha256.clone()),
            index: Some(0),
            engine_state: Some(serde_json::json!({
                "backtest_id": backtest_id,
                "revision_id": "builtin",
                "dataset_sha256": dataset_sha256,
                "aggregator": {
                    "timeframes": [{"label": "2m", "minutes": 2}]
                }
            })),
            finish_job: None,
            replay_job: None,
        };

        let first = state.chart_bars_page(backtest_id, 0, 2).await.unwrap();
        assert!(first.timeframes["2m"].is_empty());
        let second = state.chart_bars_page(backtest_id, 2, 2).await.unwrap();
        let bars = &second.timeframes["2m"];
        assert_eq!(bars.len(), 2);
        assert_eq!(bars[0].completed_at_index, 2);
        assert_eq!(bars[0].bar.time, 0.0);
        assert_eq!(bars[1].completed_at_index, 3);
        assert_eq!(bars[1].bar.time, 120.0);
        assert!(state.chart_bars_page(Uuid::new_v4(), 0, 2).await.is_err());

        drop(state);
        clear_test_prefix(&prefix);
    }

    #[test]
    fn view_updates_are_throttled_when_batch_rate_exceeds_limit() {
        let prefix = temporary_redis_prefix();
        let state = open_test_state(prefix.clone());

        *state
            .last_view_update
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Instant::now());
        state.playback_is_playing.store(true, Ordering::Release);
        state.playback_speed.store(100, Ordering::Release);
        assert!(!state.should_publish_view_update());

        state.playback_speed.store(1, Ordering::Release);
        assert!(state.should_publish_view_update());

        state.playback_speed.store(95, Ordering::Release);
        *state
            .last_view_update
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Instant::now());
        assert!(!state.should_publish_view_update());

        state.limit_view_updates.store(false, Ordering::Release);
        assert!(state.should_publish_view_update());

        drop(state);
        clear_test_prefix(&prefix);
    }

    #[test]
    fn replacing_pending_cursor_event_relinks_idempotency_record() {
        let prefix = temporary_redis_prefix();
        let mut store = RedisStore::open(&test_redis_url(), prefix.clone()).unwrap();
        let request_id = Uuid::new_v4();
        let old_event_id = Uuid::new_v4();
        let old_row = OutboxRecord {
            id: 1,
            event_id: old_event_id.to_string(),
            payload: Vec::new(),
            published_at: None,
            request_id: Some(request_id.to_string()),
        };
        let request = CursorRequestRecord {
            operation: "next".to_string(),
            event_id: Some(old_event_id.to_string()),
            response_json: None,
            error_message: None,
        };
        let mut pipe = redis::pipe();
        pipe.atomic();
        store.queue_outbox(&mut pipe, &old_row).unwrap();
        store
            .queue_cursor_request(&mut pipe, request_id, &request)
            .unwrap();
        execute_atomic(&mut store, pipe).unwrap();

        let backtest_id = Uuid::new_v4();
        let view = BacktestView {
            status: BacktestStatus::Ready,
            backtest_id: Some(backtest_id),
            revision_id: builtin_revision(),
            symbol: Some("TEST".to_string()),
            dataset_sha256: Some("test-dataset".to_string()),
            index: Some(0),
            size: 1,
            can_prev: false,
            can_next: false,
            candle: Some(Candle {
                timestamp: 1,
                open: 1.0,
                high: 1.0,
                low: 1.0,
                close: 1.0,
                volume: 1.0,
            }),
        };
        replace_pending_cursor_event(
            &mut store,
            &view,
            CursorOperation::Replay,
            None,
            Some(request_id),
        )
        .unwrap();

        let outbox = store.first_outbox().unwrap().unwrap();
        let request = store.cursor_request(request_id).unwrap().unwrap();
        let parsed: CursorEvent = serde_json::from_slice(&outbox.payload).unwrap();
        assert_ne!(outbox.event_id, old_event_id.to_string());
        assert_eq!(
            outbox.request_id.as_deref(),
            Some(request_id.to_string().as_str())
        );
        assert_eq!(request.event_id.as_deref(), Some(outbox.event_id.as_str()));
        assert_eq!(parsed.event_id.to_string(), outbox.event_id);
        store.clear().unwrap();
    }

    #[test]
    fn recovery_replays_when_pending_target_is_behind_engine_state() {
        let prefix = temporary_redis_prefix();
        let mut store = RedisStore::open(&test_redis_url(), prefix.clone()).unwrap();
        let backtest_id = Uuid::new_v4();
        let snapshot = Snapshot {
            status: BacktestStatus::Ready,
            backtest_id: Some(backtest_id),
            revision_id: builtin_revision(),
            symbol: Some("TEST".to_string()),
            candles: Arc::new(Vec::new()),
            dataset_sha256: Some("test-dataset".to_string()),
            index: Some(0),
            engine_state: Some(fake_engine_state(Some(backtest_id.to_string()), Some(1))),
            finish_job: None,
            replay_job: None,
        };

        let (operation, base_state) = recovery_cursor_operation(&mut store, &snapshot).unwrap();
        assert!(matches!(operation, CursorOperation::Replay));
        assert!(base_state.is_none());
        store.clear().unwrap();
    }

    async fn process_pending(state: &AppState) -> (Uuid, i64, BacktestView) {
        let event = state.next_cursor_event().unwrap().unwrap();
        let parsed: CursorEvent = serde_json::from_slice(&event.payload).unwrap();
        let mut engine_state = if matches!(parsed.operation, CursorOperation::Restore) {
            parsed
                .base_engine_state
                .clone()
                .expect("restore event has a target snapshot")
        } else {
            fake_engine_state(
                parsed.state.backtest_id.map(|id| id.to_string()),
                parsed.state.index,
            )
        };
        engine_state["revision_id"] = serde_json::json!(parsed.state.revision_id);
        let indicator_values = if matches!(parsed.operation, CursorOperation::Advance) {
            parsed
                .candles
                .iter()
                .map(|item| {
                    serde_json::json!({
                        "name": "test-indicator",
                        "timeframe": "1m",
                        "value": 12.5,
                        "completedAtIndex": item.index,
                    })
                })
                .collect()
        } else {
            Vec::new()
        };
        let strategy_signals = if matches!(parsed.operation, CursorOperation::Advance)
            && parsed.candles.iter().any(|item| item.index == 1)
        {
            vec![serde_json::json!({
                "id": "test-strategy:1:buy",
                "strategy": "test-strategy",
                "action": "buy",
                "timeframe": "1m",
                "completedAtIndex": 1,
                "fastValue": 101.0,
                "slowValue": 100.0,
            })]
        } else {
            Vec::new()
        };
        let has_test_fill = matches!(parsed.operation, CursorOperation::Advance)
            && parsed.candles.iter().any(|item| item.index == 1);
        let indicator_markers = if has_test_fill {
            vec![serde_json::json!({
                "id": "test-indicator-marker:1",
                "name": "test-indicator",
                "timeframe": "1m",
                "completedAtIndex": 1,
                "position": "aboveBar",
                "shape": "circle",
                "color": "#089981",
            })]
        } else {
            Vec::new()
        };
        let execution_intents = if has_test_fill {
            vec![
                serde_json::json!({
                    "eventId": format!("{}:1:0:pending-entry-1", parsed.event_id),
                    "type": "fill",
                    "payload": {
                        "orderId": "order:0:rewind-test:entry-1",
                        "signalId": "entry-1",
                        "strategy": "rewind-test",
                        "action": "buy",
                        "timeframe": "1m",
                        "symbol": parsed.state.symbol,
                        "index": 1,
                        "timestamp": 60_000,
                        "price": 95.0,
                        "quantity": 5.0,
                        "cash": 7_025.0,
                        "equity": 10_000.0,
                        "realizedPnl": 0.0,
                        "tradePnl": null,
                        "unrealizedPnl": 0.0,
                        "positionQuantity": 30.0,
                        "entryPrice": 99.16666666666667,
                    }
                }),
                serde_json::json!({
                    "eventId": format!("{}:1:1:market-entry-2", parsed.event_id),
                    "type": "fill",
                    "payload": {
                        "orderId": "order:1:rewind-test:entry-2-market",
                        "signalId": "entry-2-market",
                        "strategy": "rewind-test",
                        "action": "buy",
                        "timeframe": "1m",
                        "symbol": parsed.state.symbol,
                        "index": 1,
                        "timestamp": 60_000,
                        "price": 100.0,
                        "quantity": 5.0,
                        "cash": 6_525.0,
                        "equity": 10_025.0,
                        "realizedPnl": 0.0,
                        "tradePnl": null,
                        "unrealizedPnl": 25.0,
                        "positionQuantity": 35.0,
                        "entryPrice": 99.28571428571429,
                    }
                }),
            ]
        } else {
            Vec::new()
        };
        let result = serde_json::json!({
            "schema_version": 1,
            "event_id": parsed.event_id,
            "op_seq": parsed.op_seq,
            "backtest_id": parsed.state.backtest_id,
            "cursor_index": parsed.state.index,
            "engine_state": engine_state,
            "indicator_values": indicator_values,
            "indicator_markers": indicator_markers,
            "strategy_signals": strategy_signals,
            "execution_intents": execution_intents,
        });
        assert!(
            state
                .apply_engine_result(&serde_json::to_vec(&result).unwrap())
                .await
                .unwrap()
        );
        (parsed.event_id, parsed.op_seq, parsed.state)
    }

    #[tokio::test]
    async fn activating_a_revision_resets_cursor_and_binds_the_event_to_its_hash() {
        let prefix = temporary_redis_prefix();
        let state = std::sync::Arc::new(open_test_state(prefix.clone()));
        let revision_id = "a".repeat(64);
        let request_id = Uuid::new_v4();
        let activation_state = std::sync::Arc::clone(&state);
        let activation = tokio::spawn(async move {
            activation_state
                .activate_revision(
                    request_id,
                    "TEST".to_string(),
                    dataset::LoadedDataset {
                        candles: vec![Candle {
                            timestamp: 1,
                            open: 1.0,
                            high: 1.0,
                            low: 1.0,
                            close: 1.0,
                            volume: 1.0,
                        }],
                        sha256: "test-dataset".to_string(),
                    },
                    revision_id,
                )
                .await
        });
        tokio::task::yield_now().await;
        let event = state.next_cursor_event().unwrap().unwrap();
        let parsed: CursorEvent = serde_json::from_slice(&event.payload).unwrap();
        assert_eq!(parsed.state.revision_id, "a".repeat(64));
        assert!(matches!(parsed.operation, CursorOperation::Reset));
        process_pending(&state).await;
        let active = activation.await.unwrap().unwrap();
        assert_eq!(active.revision_id, "a".repeat(64));
        assert_eq!(active.index, None);

        drop(state);
        clear_test_prefix(&prefix);
    }

    #[tokio::test]
    async fn activating_a_new_revision_reuses_the_active_dataset_for_same_symbol() {
        let prefix = temporary_redis_prefix();
        let state = std::sync::Arc::new(open_test_state(prefix.clone()));
        let initial_activation_state = std::sync::Arc::clone(&state);
        let initial_activation = tokio::spawn(async move {
            initial_activation_state
                .activate(
                    Uuid::new_v4(),
                    "TEST".to_string(),
                    dataset::LoadedDataset {
                        candles: vec![Candle {
                            timestamp: 1,
                            open: 1.0,
                            high: 1.0,
                            low: 1.0,
                            close: 1.0,
                            volume: 1.0,
                        }],
                        sha256: "test-dataset".to_string(),
                    },
                )
                .await
        });
        tokio::task::yield_now().await;
        process_pending(&state).await;
        let initial_view = initial_activation.await.unwrap().unwrap();
        let initial_backtest_id = initial_view.backtest_id;
        let original_candles = {
            let snapshot = state.snapshot.lock().await;
            std::sync::Arc::clone(&snapshot.candles)
        };

        assert!(
            state
                .activate_revision_from_memory(Uuid::new_v4(), "OTHER".to_string(), "b".repeat(64),)
                .await
                .unwrap()
                .is_none()
        );

        let revision_id = "c".repeat(64);
        let request_id = Uuid::new_v4();
        let reactivation_state = std::sync::Arc::clone(&state);
        let reactivation = tokio::spawn(async move {
            reactivation_state
                .activate_revision_from_memory(request_id, "TEST".to_string(), revision_id)
                .await
        });
        tokio::task::yield_now().await;
        let event = state.next_cursor_event().unwrap().unwrap();
        let parsed: CursorEvent = serde_json::from_slice(&event.payload).unwrap();
        assert_eq!(parsed.state.revision_id, "c".repeat(64));
        process_pending(&state).await;
        let reactivated_view = reactivation.await.unwrap().unwrap().unwrap();
        assert_eq!(reactivated_view.revision_id, "c".repeat(64));
        assert_ne!(reactivated_view.backtest_id, initial_backtest_id);

        let snapshot = state.snapshot.lock().await;
        assert!(std::sync::Arc::ptr_eq(&original_candles, &snapshot.candles));
        assert_eq!(snapshot.dataset_sha256.as_deref(), Some("test-dataset"));
        drop(snapshot);
        drop(state);
        clear_test_prefix(&prefix);
    }

    #[tokio::test]
    async fn undo_revision_reactivates_the_target_only_when_the_expected_revision_is_active() {
        let prefix = temporary_redis_prefix();
        let state = std::sync::Arc::new(open_test_state(prefix.clone()));
        let initial_activation_state = std::sync::Arc::clone(&state);
        let initial_activation = tokio::spawn(async move {
            initial_activation_state
                .activate(
                    Uuid::new_v4(),
                    "TEST".to_string(),
                    dataset::LoadedDataset {
                        candles: vec![Candle {
                            timestamp: 1,
                            open: 1.0,
                            high: 1.0,
                            low: 1.0,
                            close: 1.0,
                            volume: 1.0,
                        }],
                        sha256: "test-dataset".to_string(),
                    },
                )
                .await
        });
        tokio::task::yield_now().await;
        process_pending(&state).await;
        let initial_view = initial_activation.await.unwrap().unwrap();

        let applied_revision = "c".repeat(64);
        let apply_request_id = Uuid::new_v4();
        let apply_state = std::sync::Arc::clone(&state);
        let apply = tokio::spawn(async move {
            apply_state
                .activate_revision_from_memory(
                    apply_request_id,
                    "TEST".to_string(),
                    applied_revision,
                )
                .await
        });
        tokio::task::yield_now().await;
        process_pending(&state).await;
        let applied_view = apply.await.unwrap().unwrap().unwrap();

        let undo_request_id = Uuid::new_v4();
        let undo_state = std::sync::Arc::clone(&state);
        let expected_revision_id = applied_view.revision_id.clone();
        let target_revision_id = initial_view.revision_id.clone();
        let undo = tokio::spawn(async move {
            undo_state
                .undo_revision(
                    undo_request_id,
                    applied_view.backtest_id.unwrap(),
                    &expected_revision_id,
                    &target_revision_id,
                )
                .await
        });
        tokio::task::yield_now().await;
        process_pending(&state).await;
        let undone_view = undo.await.unwrap().unwrap();
        assert_eq!(undone_view.revision_id, initial_view.revision_id);
        assert_ne!(undone_view.backtest_id, initial_view.backtest_id);

        let retried = state
            .undo_revision(
                undo_request_id,
                applied_view.backtest_id.unwrap(),
                &applied_view.revision_id,
                &initial_view.revision_id,
            )
            .await
            .unwrap();
        assert_eq!(retried.backtest_id, undone_view.backtest_id);

        let stale_undo = state
            .undo_revision(
                Uuid::new_v4(),
                undone_view.backtest_id.unwrap(),
                &applied_view.revision_id,
                &initial_view.revision_id,
            )
            .await;
        assert!(
            stale_undo
                .unwrap_err()
                .to_string()
                .contains("active revision changed")
        );

        drop(state);
        clear_test_prefix(&prefix);
    }

    #[tokio::test]
    async fn finish_runner_atomically_commits_outputs_cursor_and_completion() {
        let prefix = temporary_redis_prefix();
        let state = std::sync::Arc::new(open_test_state(prefix.clone()));
        let loaded = dataset::LoadedDataset {
            candles: vec![
                Candle {
                    timestamp: 0,
                    open: 100.0,
                    high: 102.0,
                    low: 99.0,
                    close: 101.0,
                    volume: 10.0,
                },
                Candle {
                    timestamp: 60_000,
                    open: 101.0,
                    high: 103.0,
                    low: 100.0,
                    close: 102.0,
                    volume: 12.0,
                },
            ],
            sha256: "test-dataset".to_string(),
        };
        let activate_state = std::sync::Arc::clone(&state);
        let activation = tokio::spawn(async move {
            activate_state
                .activate(Uuid::new_v4(), "TEST".to_string(), loaded)
                .await
        });
        tokio::task::yield_now().await;
        process_pending(&state).await;
        let active = activation.await.unwrap().unwrap();
        let backtest_id = active.backtest_id.unwrap();
        let finish_id = Uuid::new_v4();
        let job = FinishJob {
            progress: FinishProgress {
                finish_id,
                status: FinishStatus::Queued,
                start_index: 0,
                processed_index: None,
                total: 2,
                error: None,
            },
            idempotency_key: Uuid::new_v4(),
            backtest_id,
            revision_id: "builtin".to_string(),
            symbol: "TEST".to_string(),
            dataset_sha256: "test-dataset".to_string(),
        };
        {
            let mut snapshot = state.snapshot.lock().await;
            snapshot.finish_job = Some(job);
            state.persist_finish_job(&snapshot).unwrap();
        }

        let claimed = state.claim_finish_job().await.unwrap().unwrap();
        assert_eq!(claimed.finish_id, finish_id);
        assert_eq!(claimed.cursor_index, None);
        assert!(state.claim_finish_job().await.unwrap().is_none());
        state
            .heartbeat_finish_runner(finish_id, claimed.claim_token)
            .await
            .unwrap();
        assert!(state.navigate_next(Uuid::new_v4()).await.is_err());
        assert!(state.set_playing(true).await.is_err());

        let portfolio_checkpoint = serde_json::json!({
            "version": 1,
            "initialCash": 10_000.0,
            "cash": 7_500.0,
            "reservedCollateral": 0.0,
            "longLots": [],
            "shortLots": [],
            "realizedPnl": 0.0,
            "closedTrades": 0
        });
        let engine_state = serde_json::json!({
            "schema_version": ENGINE_STATE_SCHEMA_VERSION,
            "engine_semantics_version": ENGINE_SEMANTICS_VERSION,
            "backtest_id": backtest_id,
            "revision_id": "builtin",
            "cursor_index": 1,
            "dataset_sha256": "test-dataset",
            "config_hash": "valid-config",
            "aggregator": {},
            "indicator": {},
            "executor": {
                "portfolio": portfolio_checkpoint.clone()
            }
        });
        let progress_request = RunnerProgressRequest {
            finish_id,
            claim_token: claimed.claim_token,
            from_index: 0,
            through_index: 1,
            engine_state: engine_state.clone(),
            indicator_values: vec![
                serde_json::json!({
                    "name": "runner-test",
                    "timeframe": "1m",
                    "value": 101.0,
                    "completedAtIndex": 0
                }),
                serde_json::json!({
                    "name": "runner-test",
                    "timeframe": "1m",
                    "value": 102.0,
                    "completedAtIndex": 1
                }),
            ],
            indicator_markers: vec![serde_json::json!({
                "id": "indicator:runner-test:1m:0:0",
                "name": "runner-test",
                "timeframe": "1m",
                "completedAtIndex": 0,
                "position": "atPrice",
                "price": 100.0,
                "shape": "arrowUp",
                "color": "#089981",
                "label": "Entry"
            })],
            strategy_signals: Vec::new(),
            execution_intents: vec![serde_json::json!({
                    "eventId": "runner-fill-0",
                    "type": "fill",
                    "payload": {
                        "orderId": "order:0:runner-test:runner-buy",
                        "signalId": "runner-buy",
                        "strategy": "runner-test",
                        "action": "buy",
                        "positionSide": "long",
                        "effect": "open",
                        "timeframe": "1m",
                        "symbol": "TEST",
                        "index": 0,
                        "timestamp": 1_700_000_000_000_i64,
                        "price": 100.0,
                        "quantity": 100.0,
                        "cash": 0.0,
                        "availableCash": 0.0,
                        "reservedCollateral": 0.0,
                        "equity": 10_000.0,
                        "realizedPnl": 0.0,
                        "tradePnl": null,
                        "unrealizedPnl": 0.0,
                        "positionQuantity": 100.0,
                        "entryPrice": 100.0
                    }
            })],
            portfolio_snapshots: vec![serde_json::json!({
                "index": 0,
                "portfolio": portfolio_checkpoint.clone()
            })],
        };
        let keep_running = state
            .apply_runner_progress(progress_request.clone())
            .await
            .unwrap();

        assert!(!keep_running);
        assert!(!state.apply_runner_progress(progress_request).await.unwrap());
        assert_eq!(state.view().await.index, Some(1));
        let portfolio_checkpoint = state
            .store_lock()
            .unwrap()
            .portfolio_snapshot_at_or_before(backtest_id, 0)
            .unwrap()
            .unwrap();
        assert_eq!(portfolio_checkpoint.0, 0);
        let report_portfolio = state
            .portfolio_at_cursor(backtest_id, 0)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(report_portfolio["index"], serde_json::json!(0));
        assert_eq!(report_portfolio["as_of_index"], serde_json::json!(0));
        assert_eq!(
            report_portfolio["portfolio"],
            serde_json::json!({
                "version": 1,
                "initialCash": 10_000.0,
                "cash": 7_500.0,
                "reservedCollateral": 0.0,
                "longLots": [],
                "shortLots": [],
                "realizedPnl": 0.0,
                "closedTrades": 0
            })
        );
        let progress = state
            .snapshot
            .lock()
            .await
            .finish_job
            .as_ref()
            .unwrap()
            .progress
            .clone();
        assert_eq!(progress.status, FinishStatus::Completed);
        assert_eq!(progress.processed_index, Some(1));
        let recovery = state.recovery_state().await.unwrap();
        let recovered_finish = recovery.finish_progress.unwrap();
        assert_eq!(recovered_finish.status, FinishStatus::Completed);
        assert_eq!(recovered_finish.processed_index, Some(1));
        let points = state
            .indicator_values_page(backtest_id, 0, 2)
            .await
            .unwrap();
        assert_eq!(points.len(), 2);
        let markers = state
            .indicator_markers_page(backtest_id, 0, 2)
            .await
            .unwrap();
        assert_eq!(markers.len(), 1);
        assert_eq!(markers[0]["id"], "indicator:runner-test:1m:0:0");
        let executions = state
            .execution_intents_page(backtest_id, 0, 2)
            .await
            .unwrap();
        assert_eq!(executions.len(), 1);
        assert_eq!(executions[0]["eventId"], "runner-fill-0");
        let saved = state
            .store_lock()
            .unwrap()
            .engine_snapshot(backtest_id, 1)
            .unwrap()
            .unwrap();
        assert_eq!(saved, engine_state);

        drop(state);
        clear_test_prefix(&prefix);
    }

    #[tokio::test]
    async fn finish_idempotency_survives_cursor_navigation_after_cancel() {
        let prefix = temporary_redis_prefix();
        let state = std::sync::Arc::new(open_test_state(prefix.clone()));
        let loaded = dataset::LoadedDataset {
            candles: vec![
                Candle {
                    timestamp: 0,
                    open: 100.0,
                    high: 102.0,
                    low: 99.0,
                    close: 101.0,
                    volume: 10.0,
                },
                Candle {
                    timestamp: 60_000,
                    open: 101.0,
                    high: 103.0,
                    low: 100.0,
                    close: 102.0,
                    volume: 12.0,
                },
            ],
            sha256: "test-dataset".to_string(),
        };
        let activate_state = std::sync::Arc::clone(&state);
        let activation = tokio::spawn(async move {
            activate_state
                .activate(Uuid::new_v4(), "TEST".to_string(), loaded)
                .await
        });
        tokio::task::yield_now().await;
        process_pending(&state).await;
        activation.await.unwrap().unwrap();

        let idempotency_key = Uuid::new_v4();
        let started = state.start_finish(idempotency_key).await.unwrap();
        let cancelled = state.cancel_finish(started.finish_id).await.unwrap();
        assert_eq!(cancelled.status, FinishStatus::Cancelled);

        let navigate_state = std::sync::Arc::clone(&state);
        let navigation =
            tokio::spawn(async move { navigate_state.navigate_next(Uuid::new_v4()).await });
        tokio::task::yield_now().await;
        process_pending(&state).await;
        assert_eq!(navigation.await.unwrap().unwrap().index, Some(0));
        assert!(state.snapshot.lock().await.finish_job.is_none());

        let retried = state.start_finish(idempotency_key).await.unwrap();
        assert_eq!(retried.finish_id, started.finish_id);
        assert_eq!(retried.status, FinishStatus::Cancelled);
        assert!(state.snapshot.lock().await.finish_job.is_none());

        drop(state);
        clear_test_prefix(&prefix);
    }

    #[tokio::test]
    async fn cursor_operations_wait_for_engine_and_snapshots_restore_on_prev() {
        let prefix = temporary_redis_prefix();
        let state = std::sync::Arc::new(open_test_state(prefix.clone()));
        state.set_playback_batch_size(2).await.unwrap();
        let loaded = dataset::LoadedDataset {
            candles: vec![
                Candle {
                    timestamp: 1,
                    open: 1.0,
                    high: 1.0,
                    low: 1.0,
                    close: 1.0,
                    volume: 1.0,
                },
                Candle {
                    timestamp: 2,
                    open: 1.0,
                    high: 1.0,
                    low: 1.0,
                    close: 1.0,
                    volume: 1.0,
                },
            ],
            sha256: "test-dataset".to_string(),
        };
        let activation_request_id = Uuid::new_v4();
        let activation_state = std::sync::Arc::clone(&state);
        let activation = tokio::spawn(async move {
            activation_state
                .activate(activation_request_id, "TEST".to_string(), loaded)
                .await
        });
        let duplicate_state = std::sync::Arc::clone(&state);
        let pending_duplicate = tokio::spawn(async move {
            duplicate_state
                .activate(
                    activation_request_id,
                    "TEST".to_string(),
                    dataset::LoadedDataset {
                        candles: Vec::new(),
                        sha256: "changed-dataset".to_string(),
                    },
                )
                .await
        });
        tokio::task::yield_now().await;
        let (_, activation_seq, activation_view) = process_pending(&state).await;
        assert_eq!(activation_view.index, None);
        let original_view = activation.await.unwrap().unwrap();
        assert_eq!(original_view.index, None);
        let pending_duplicate_view = pending_duplicate.await.unwrap().unwrap();
        assert_eq!(
            pending_duplicate_view.backtest_id,
            original_view.backtest_id
        );
        let duplicate_activation = state
            .activate(
                activation_request_id,
                "TEST".to_string(),
                dataset::LoadedDataset {
                    candles: Vec::new(),
                    sha256: "changed-dataset".to_string(),
                },
            )
            .await
            .unwrap();
        assert_eq!(duplicate_activation.backtest_id, original_view.backtest_id);
        assert!(state.next_cursor_event().unwrap().is_none());

        let next_request_id = Uuid::new_v4();
        let next_state = std::sync::Arc::clone(&state);
        let next = tokio::spawn(async move { next_state.navigate_next(next_request_id).await });
        tokio::task::yield_now().await;
        let duplicate_state = std::sync::Arc::clone(&state);
        let duplicate =
            tokio::spawn(async move { duplicate_state.navigate_next(next_request_id).await });
        tokio::task::yield_now().await;
        let (_, next_seq, next_view) = process_pending(&state).await;
        assert_eq!(next_view.index, Some(1));
        let points = state
            .indicator_values_page(original_view.backtest_id.unwrap(), 0, 1)
            .await
            .unwrap();
        assert_eq!(points.len(), 1);
        assert_eq!(points[0].name, "test-indicator");
        assert_eq!(points[0].completed_at_index, 0);
        assert_eq!(next_seq, activation_seq + 1);
        assert_eq!(next.await.unwrap().unwrap().index, Some(1));
        assert_eq!(duplicate.await.unwrap().unwrap().index, Some(1));
        assert!(state.next_cursor_event().unwrap().is_none());
        assert_eq!(
            state.navigate_next(next_request_id).await.unwrap().index,
            Some(1)
        );
        assert!(state.next_cursor_event().unwrap().is_none());
        assert!(
            state
                .navigate_prev(next_request_id)
                .await
                .unwrap_err()
                .to_string()
                .contains("different cursor operation")
        );

        assert_eq!(
            state.navigate_next(Uuid::new_v4()).await.unwrap().index,
            Some(1)
        );
        let signals = state
            .strategy_signals_page(original_view.backtest_id.unwrap(), 0, 2)
            .await
            .unwrap();
        assert_eq!(signals.len(), 1);
        assert_eq!(signals[0]["action"], "buy");

        let boundary_request_id = Uuid::new_v4();
        assert_eq!(
            state
                .navigate_next(boundary_request_id)
                .await
                .unwrap()
                .index,
            Some(1)
        );
        assert!(state.next_cursor_event().unwrap().is_none());

        let prev_state = std::sync::Arc::clone(&state);
        let prev = tokio::spawn(async move { prev_state.navigate_prev(Uuid::new_v4()).await });
        tokio::task::yield_now().await;
        let event = state.next_cursor_event().unwrap().unwrap();
        let parsed: CursorEvent = serde_json::from_slice(&event.payload).unwrap();
        assert!(matches!(parsed.operation, CursorOperation::Replay));
        assert!(parsed.base_engine_state.is_none());
        process_pending(&state).await;
        assert_eq!(prev.await.unwrap().unwrap().index, Some(0));
        assert_eq!(
            state
                .navigate_next(boundary_request_id)
                .await
                .unwrap()
                .index,
            Some(1)
        );
        assert_eq!(state.view().await.index, Some(0));

        drop(state);
        clear_test_prefix(&prefix);
    }

    #[tokio::test]
    async fn rewinding_truncates_future_outputs_and_readvance_replaces_them() {
        let prefix = temporary_redis_prefix();
        let state = std::sync::Arc::new(open_test_state(prefix.clone()));
        let activation_state = std::sync::Arc::clone(&state);
        let activation = tokio::spawn(async move {
            activation_state
                .activate(
                    Uuid::new_v4(),
                    "TEST".to_string(),
                    dataset::LoadedDataset {
                        candles: (0..2)
                            .map(|index| Candle {
                                timestamp: index * 60_000,
                                open: 100.0,
                                high: 101.0,
                                low: 99.0,
                                close: 100.0,
                                volume: 1.0,
                            })
                            .collect(),
                        sha256: "test-dataset".to_string(),
                    },
                )
                .await
        });
        tokio::task::yield_now().await;
        process_pending(&state).await;
        let active = activation.await.unwrap().unwrap();
        let backtest_id = active.backtest_id.unwrap();

        for expected_index in [0, 1] {
            let next_state = std::sync::Arc::clone(&state);
            let next = tokio::spawn(async move { next_state.navigate_next(Uuid::new_v4()).await });
            tokio::task::yield_now().await;
            process_pending(&state).await;
            assert_eq!(next.await.unwrap().unwrap().index, Some(expected_index));
            if expected_index == 0 {
                let snapshot = state
                    .store_lock()
                    .unwrap()
                    .engine_snapshot(backtest_id, 0)
                    .unwrap()
                    .unwrap();
                assert_eq!(snapshot["executor"]["version"], 2);
                assert_eq!(snapshot["executor"]["lots"].as_array().unwrap().len(), 1);
                assert_eq!(
                    snapshot["executor"]["pendingOrders"]
                        .as_array()
                        .unwrap()
                        .len(),
                    1
                );
            }
        }

        let old_fill = state
            .execution_intents_page(backtest_id, 0, 2)
            .await
            .unwrap();
        assert_eq!(old_fill.len(), 2);
        let old_event_id = old_fill[0]["eventId"].as_str().unwrap().to_string();
        let old_fill_payloads: Vec<Value> = old_fill
            .iter()
            .map(|fill| fill["payload"].clone())
            .collect();
        let old_snapshot = state
            .store_lock()
            .unwrap()
            .engine_snapshot(backtest_id, 1)
            .unwrap()
            .unwrap();
        assert_eq!(
            old_snapshot["executor"]["lots"].as_array().unwrap().len(),
            3
        );
        assert_eq!(
            old_snapshot["executor"]["pendingOrders"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let target_snapshot = state
            .store_lock()
            .unwrap()
            .engine_snapshot(backtest_id, 0)
            .unwrap()
            .unwrap();
        assert_eq!(
            state
                .indicator_values_page(backtest_id, 0, 2)
                .await
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            state
                .indicator_markers_page(backtest_id, 0, 2)
                .await
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            state
                .strategy_signals_page(backtest_id, 0, 2)
                .await
                .unwrap()
                .len(),
            1
        );
        assert!(
            state
                .store_lock()
                .unwrap()
                .engine_snapshot(backtest_id, 1)
                .unwrap()
                .is_some()
        );

        let previous_state = std::sync::Arc::clone(&state);
        let previous =
            tokio::spawn(async move { previous_state.navigate_prev(Uuid::new_v4()).await });
        tokio::task::yield_now().await;
        let previous_event: CursorEvent =
            serde_json::from_slice(&state.next_cursor_event().unwrap().unwrap().payload).unwrap();
        assert!(matches!(previous_event.operation, CursorOperation::Restore));
        let restored_executor = &previous_event.base_engine_state.as_ref().unwrap()["executor"];
        assert_eq!(restored_executor["lots"].as_array().unwrap().len(), 1);
        assert_eq!(
            restored_executor["pendingOrders"].as_array().unwrap().len(),
            1
        );
        process_pending(&state).await;
        assert_eq!(previous.await.unwrap().unwrap().index, Some(0));
        {
            let current = state.snapshot.lock().await;
            assert_eq!(current.engine_state.as_ref(), Some(&target_snapshot));
        }
        let persisted_engine_state = state
            .store_lock()
            .unwrap()
            .app_state()
            .unwrap()
            .engine_state
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&persisted_engine_state).unwrap(),
            target_snapshot
        );

        assert_eq!(
            state
                .indicator_values_page(backtest_id, 0, 2)
                .await
                .unwrap()
                .len(),
            1
        );
        assert!(
            state
                .indicator_markers_page(backtest_id, 0, 2)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            state
                .strategy_signals_page(backtest_id, 0, 2)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            state
                .execution_intents_page(backtest_id, 0, 2)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            state
                .store_lock()
                .unwrap()
                .engine_snapshot(backtest_id, 1)
                .unwrap()
                .is_none()
        );
        assert!(
            state
                .store_lock()
                .unwrap()
                .engine_snapshot(backtest_id, 0)
                .unwrap()
                .is_some()
        );

        let next_state = std::sync::Arc::clone(&state);
        let next = tokio::spawn(async move { next_state.navigate_next(Uuid::new_v4()).await });
        tokio::task::yield_now().await;
        process_pending(&state).await;
        assert_eq!(next.await.unwrap().unwrap().index, Some(1));
        {
            let current = state.snapshot.lock().await;
            assert_eq!(current.engine_state.as_ref(), Some(&old_snapshot));
        }

        let replayed_fills = state
            .execution_intents_page(backtest_id, 0, 2)
            .await
            .unwrap();
        assert_eq!(replayed_fills.len(), 2);
        assert_ne!(replayed_fills[0]["eventId"].as_str().unwrap(), old_event_id);
        assert_eq!(
            replayed_fills
                .iter()
                .map(|fill| fill["payload"].clone())
                .collect::<Vec<_>>(),
            old_fill_payloads
        );
        assert_eq!(
            state
                .store_lock()
                .unwrap()
                .engine_snapshot(backtest_id, 1)
                .unwrap()
                .unwrap(),
            old_snapshot
        );
        assert_eq!(
            state
                .indicator_values_page(backtest_id, 0, 2)
                .await
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            state
                .indicator_markers_page(backtest_id, 0, 2)
                .await
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            state
                .strategy_signals_page(backtest_id, 0, 2)
                .await
                .unwrap()
                .len(),
            1
        );

        drop(state);
        clear_test_prefix(&prefix);
    }

    #[tokio::test]
    async fn playback_setting_changes_are_published_to_subscribers() {
        let prefix = temporary_redis_prefix();
        let state = open_test_state(prefix.clone());
        let mut updates = state.subscribe_updates();

        let settings = state.set_playback_batch_size(100).await.unwrap();
        assert_eq!(settings.batch_size, 100);
        let update = updates.recv().await.unwrap();
        let encoded = serde_json::to_value(update).unwrap();
        assert_eq!(encoded["type"], "playback_settings");
        assert_eq!(encoded["settings"]["batch_size"], 100);

        state.set_playback_speed(25).await.unwrap();
        let update = updates.recv().await.unwrap();
        let encoded = serde_json::to_value(update).unwrap();
        assert_eq!(encoded["type"], "playback_settings");
        assert_eq!(encoded["settings"]["speed"], 25);

        state.set_view_update_limit(false).await;
        let update = updates.recv().await.unwrap();
        let encoded = serde_json::to_value(update).unwrap();
        assert_eq!(encoded["type"], "playback_settings");
        assert_eq!(encoded["settings"]["limit_view_updates"], false);

        drop(state);
        clear_test_prefix(&prefix);
    }

    #[tokio::test]
    async fn navigation_uses_the_configured_batch_size() {
        let prefix = temporary_redis_prefix();
        let state = std::sync::Arc::new(open_test_state(prefix.clone()));
        assert_eq!(state.playback_settings().await.speed, 1);
        assert_eq!(
            state.playback_settings().await.batch_size,
            DEFAULT_ADVANCE_BATCH_SIZE
        );
        assert!(
            state
                .set_playback_batch_size(MIN_ADVANCE_BATCH_SIZE - 1)
                .await
                .is_err()
        );
        assert!(
            state
                .set_playback_batch_size(MAX_FINISH_BATCH_SIZE + 1)
                .await
                .is_err()
        );
        assert_eq!(
            state
                .set_playback_batch_size(MAX_FINISH_BATCH_SIZE)
                .await
                .unwrap()
                .batch_size,
            MAX_FINISH_BATCH_SIZE
        );
        state
            .set_playback_batch_size(DEFAULT_ADVANCE_BATCH_SIZE)
            .await
            .unwrap();
        let activation_state = std::sync::Arc::clone(&state);
        let activation = tokio::spawn(async move {
            activation_state
                .activate(
                    Uuid::new_v4(),
                    "TEST".to_string(),
                    dataset::LoadedDataset {
                        candles: (0..2_502)
                            .map(|index| Candle {
                                timestamp: index as i64 + 1,
                                open: 1.0,
                                high: 1.0,
                                low: 1.0,
                                close: 1.0,
                                volume: 1.0,
                            })
                            .collect(),
                        sha256: "test-dataset".to_string(),
                    },
                )
                .await
        });
        tokio::task::yield_now().await;
        process_pending(&state).await;
        activation.await.unwrap().unwrap();

        let first_state = std::sync::Arc::clone(&state);
        let first_advance =
            tokio::spawn(async move { first_state.navigate_next(Uuid::new_v4()).await });
        tokio::task::yield_now().await;
        let first_event: CursorEvent =
            serde_json::from_slice(&state.next_cursor_event().unwrap().unwrap().payload).unwrap();
        assert!(matches!(first_event.operation, CursorOperation::Advance));
        assert_eq!(first_event.state.index, Some(0));
        assert_eq!(first_event.candles.len(), DEFAULT_ADVANCE_BATCH_SIZE);
        assert_eq!(first_event.candles.first().unwrap().index, 0);
        assert_eq!(first_event.candles.last().unwrap().index, 0);
        process_pending(&state).await;
        assert_eq!(first_advance.await.unwrap().unwrap().index, Some(0));

        let changed_settings = state
            .set_playback_batch_size(MAX_ADVANCE_BATCH_SIZE)
            .await
            .unwrap();
        assert_eq!(changed_settings.batch_size, MAX_ADVANCE_BATCH_SIZE);

        let second_state = std::sync::Arc::clone(&state);
        let second_advance =
            tokio::spawn(async move { second_state.navigate_next(Uuid::new_v4()).await });
        tokio::task::yield_now().await;
        let second_event: CursorEvent =
            serde_json::from_slice(&state.next_cursor_event().unwrap().unwrap().payload).unwrap();
        assert_eq!(second_event.state.index, Some(1_000));
        assert_eq!(second_event.candles.len(), MAX_ADVANCE_BATCH_SIZE);
        assert_eq!(second_event.candles.first().unwrap().index, 1);
        assert_eq!(second_event.candles.last().unwrap().index, 1_000);
        process_pending(&state).await;
        assert_eq!(second_advance.await.unwrap().unwrap().index, Some(1_000));

        let third_state = std::sync::Arc::clone(&state);
        let third_advance =
            tokio::spawn(async move { third_state.navigate_next(Uuid::new_v4()).await });
        tokio::task::yield_now().await;
        let third_event: CursorEvent =
            serde_json::from_slice(&state.next_cursor_event().unwrap().unwrap().payload).unwrap();
        assert_eq!(third_event.state.index, Some(2_000));
        assert_eq!(third_event.candles.len(), MAX_ADVANCE_BATCH_SIZE);
        assert_eq!(third_event.candles.first().unwrap().index, 1_001);
        assert_eq!(third_event.candles.last().unwrap().index, 2_000);
        process_pending(&state).await;
        assert_eq!(third_advance.await.unwrap().unwrap().index, Some(2_000));

        let final_state = std::sync::Arc::clone(&state);
        let final_advance =
            tokio::spawn(async move { final_state.navigate_next(Uuid::new_v4()).await });
        tokio::task::yield_now().await;
        let final_event: CursorEvent =
            serde_json::from_slice(&state.next_cursor_event().unwrap().unwrap().payload).unwrap();
        assert_eq!(final_event.state.index, Some(2_501));
        assert_eq!(final_event.candles.len(), 501);
        assert_eq!(final_event.candles[0].index, 2_001);
        assert_eq!(final_event.candles.last().unwrap().index, 2_501);
        process_pending(&state).await;
        assert_eq!(final_advance.await.unwrap().unwrap().index, Some(2_501));

        for expected_index in [1_501, 501] {
            let previous_state = std::sync::Arc::clone(&state);
            let previous =
                tokio::spawn(async move { previous_state.navigate_prev(Uuid::new_v4()).await });
            tokio::task::yield_now().await;
            let previous_event: CursorEvent =
                serde_json::from_slice(&state.next_cursor_event().unwrap().unwrap().payload)
                    .unwrap();
            assert_eq!(previous_event.state.index, Some(expected_index));
            process_pending(&state).await;
            assert_eq!(previous.await.unwrap().unwrap().index, Some(expected_index));
        }

        drop(state);
        clear_test_prefix(&prefix);
    }

    #[tokio::test]
    async fn published_events_remain_pending_until_engine_result_and_duplicates_are_safe() {
        let prefix = temporary_redis_prefix();
        let state = open_test_state(prefix.clone());
        let activation_state = std::sync::Arc::new(state);
        let mut updates = activation_state.subscribe_updates();
        let activation_request_id = Uuid::new_v4();
        let activate_task = {
            let state = std::sync::Arc::clone(&activation_state);
            tokio::spawn(async move {
                state
                    .activate(
                        activation_request_id,
                        "TEST".to_string(),
                        dataset::LoadedDataset {
                            candles: vec![Candle {
                                timestamp: 1,
                                open: 1.0,
                                high: 1.0,
                                low: 1.0,
                                close: 1.0,
                                volume: 1.0,
                            }],
                            sha256: "test-dataset".to_string(),
                        },
                    )
                    .await
            })
        };
        tokio::task::yield_now().await;
        let pending = activation_state.next_cursor_event().unwrap().unwrap();
        activation_state
            .mark_cursor_event_published(pending.id)
            .unwrap();
        assert!(activation_state.next_cursor_event().unwrap().is_none());
        assert!(activation_state.current_update().await.unwrap().1.is_none());
        assert!(updates.try_recv().is_err());
        let parsed: CursorEvent = serde_json::from_slice(&pending.payload).unwrap();
        let result = serde_json::json!({
            "schema_version": 1,
            "event_id": parsed.event_id,
            "op_seq": parsed.op_seq,
            "backtest_id": parsed.state.backtest_id,
            "cursor_index": parsed.state.index,
            "engine_state": fake_engine_state(parsed.state.backtest_id.map(|id| id.to_string()), parsed.state.index)
        });
        let mut obsolete_schema_result = result.clone();
        obsolete_schema_result["engine_state"]["schema_version"] = serde_json::json!(1);
        assert!(
            activation_state
                .apply_engine_result(&serde_json::to_vec(&obsolete_schema_result).unwrap())
                .await
                .unwrap_err()
                .to_string()
                .contains("unsupported engine_state schema_version")
        );
        let mut legacy_result = result.clone();
        legacy_result["engine_state"]
            .as_object_mut()
            .unwrap()
            .remove("engine_semantics_version");
        assert!(
            activation_state
                .apply_engine_result(&serde_json::to_vec(&legacy_result).unwrap())
                .await
                .unwrap_err()
                .to_string()
                .contains("unsupported engine semantics version")
        );
        let encoded = serde_json::to_vec(&result).unwrap();
        assert!(
            activation_state
                .apply_engine_result(&encoded)
                .await
                .unwrap()
        );
        let update = updates.recv().await.unwrap();
        match update {
            MasterUpdate::Update {
                sequence,
                status,
                engine_state,
                playback_settings,
                ..
            } => {
                assert_eq!(sequence, 1);
                assert_eq!(status.backtest_id, parsed.state.backtest_id);
                assert!(engine_state.is_some());
                assert_eq!(playback_settings.batch_size, DEFAULT_ADVANCE_BATCH_SIZE);
            }
            MasterUpdate::PlaybackSettings { .. } => {
                panic!("expected a full state update")
            }
        }
        assert_eq!(
            activation_state
                .current_update()
                .await
                .unwrap()
                .1
                .unwrap()
                .sequence(),
            1
        );
        assert!(
            activation_state
                .apply_engine_result(&encoded)
                .await
                .unwrap()
        );
        activate_task.await.unwrap().unwrap();
        drop(activation_state);
        clear_test_prefix(&prefix);
    }

    #[tokio::test]
    async fn repeated_invalid_engine_results_fail_activation_without_leaving_pending_cursor() {
        let prefix = temporary_redis_prefix();
        let state = std::sync::Arc::new(open_test_state(prefix.clone()));
        let request_id = Uuid::new_v4();
        let activation_state = std::sync::Arc::clone(&state);
        let activation = tokio::spawn(async move {
            activation_state
                .activate(
                    request_id,
                    "TEST".to_string(),
                    dataset::LoadedDataset {
                        candles: vec![Candle {
                            timestamp: 1,
                            open: 1.0,
                            high: 1.0,
                            low: 1.0,
                            close: 1.0,
                            volume: 1.0,
                        }],
                        sha256: "test-dataset".to_string(),
                    },
                )
                .await
        });
        tokio::task::yield_now().await;
        let pending = state.next_cursor_event().unwrap().unwrap();
        let event: CursorEvent = serde_json::from_slice(&pending.payload).unwrap();
        for attempt in 1..MAX_ENGINE_RESULT_ATTEMPTS {
            let payload = if attempt == 1 {
                br#"{"op_seq":999}"#.as_slice()
            } else {
                b"{invalid json".as_slice()
            };
            assert_eq!(
                state
                    .record_engine_result_failure(
                        payload,
                        Some(event.op_seq),
                        "invalid engine result",
                    )
                    .await
                    .unwrap(),
                EngineResultFailureDisposition::Retry,
                "attempt {attempt} should be retried",
            );
        }
        assert_eq!(
            state
                .record_engine_result_failure(
                    b"{invalid json",
                    Some(event.op_seq),
                    "invalid engine result",
                )
                .await
                .unwrap(),
            EngineResultFailureDisposition::Failed
        );
        assert!(state.next_cursor_event().unwrap().is_none());
        assert_eq!(state.view().await.index, None);
        let activation_error = activation.await.unwrap().unwrap_err().to_string();
        assert!(activation_error.contains("engine operation failed"));

        let duplicate_error = state
            .activate(
                request_id,
                "TEST".to_string(),
                dataset::LoadedDataset {
                    candles: Vec::new(),
                    sha256: "changed-dataset".to_string(),
                },
            )
            .await
            .unwrap_err()
            .to_string();
        assert!(duplicate_error.contains("engine operation failed"));

        drop(state);
        clear_test_prefix(&prefix);
    }

    #[tokio::test]
    async fn repeated_invalid_cursor_results_restore_last_confirmed_index() {
        let prefix = temporary_redis_prefix();
        let state = std::sync::Arc::new(open_test_state(prefix.clone()));
        let activation_request_id = Uuid::new_v4();
        let activation_state = std::sync::Arc::clone(&state);
        let activation = tokio::spawn(async move {
            activation_state
                .activate(
                    activation_request_id,
                    "TEST".to_string(),
                    dataset::LoadedDataset {
                        candles: vec![Candle {
                            timestamp: 1,
                            open: 1.0,
                            high: 1.0,
                            low: 1.0,
                            close: 1.0,
                            volume: 1.0,
                        }],
                        sha256: "test-dataset".to_string(),
                    },
                )
                .await
        });
        tokio::task::yield_now().await;
        process_pending(&state).await;
        activation.await.unwrap().unwrap();

        let request_id = Uuid::new_v4();
        let navigation_state = std::sync::Arc::clone(&state);
        let navigation =
            tokio::spawn(async move { navigation_state.navigate_next(request_id).await });
        tokio::task::yield_now().await;
        let pending = state.next_cursor_event().unwrap().unwrap();
        let event: CursorEvent = serde_json::from_slice(&pending.payload).unwrap();
        assert_eq!(event.state.index, Some(0));
        for attempt in 1..MAX_ENGINE_RESULT_ATTEMPTS {
            let engine_error = serde_json::to_vec(&serde_json::json!({
                "schema_version": 1,
                "event_id": event.event_id,
                "op_seq": event.op_seq,
                "backtest_id": event.state.backtest_id,
                "cursor_index": event.state.index,
                "error": "user strategy threw an error",
            }))
            .unwrap();
            if attempt == 1 {
                assert!(
                    state
                        .apply_engine_result(&engine_error)
                        .await
                        .unwrap_err()
                        .to_string()
                        .contains("user strategy threw an error")
                );
            }
            assert_eq!(
                state
                    .record_engine_result_failure(
                        if attempt == 1 {
                            &engine_error
                        } else {
                            b"{invalid json"
                        },
                        Some(event.op_seq),
                        "invalid engine result",
                    )
                    .await
                    .unwrap(),
                EngineResultFailureDisposition::Retry,
                "attempt {attempt} should be retried",
            );
        }
        assert_eq!(
            state
                .record_engine_result_failure(
                    b"{invalid json",
                    Some(event.op_seq),
                    "invalid engine result",
                )
                .await
                .unwrap(),
            EngineResultFailureDisposition::Failed
        );
        assert!(
            navigation
                .await
                .unwrap()
                .unwrap_err()
                .to_string()
                .contains("engine operation failed")
        );
        assert_eq!(state.view().await.index, None);
        assert!(state.next_cursor_event().unwrap().is_none());
        assert!(
            state
                .navigate_next(request_id)
                .await
                .unwrap_err()
                .to_string()
                .contains("engine operation failed")
        );

        drop(state);
        clear_test_prefix(&prefix);
    }
}
