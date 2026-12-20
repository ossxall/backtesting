use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{sync::watch, task::JoinSet};
use uuid::Uuid;

use crate::{
    config::Config,
    engine_validation, knowledge,
    provider::{ProviderError, SourceKind},
    store::{OperationErrorRow, Store},
    subagents,
    subagents::intent::IntentAnalysis,
    subagents::memory::MemoryAgent,
    tools::{
        backtest_status::{self, CurrentBacktestState},
        playback::PlaybackAction,
    },
    utils::{contains_secret_material, sha256_hex, validate_sha256},
};

const VALIDATION_REPAIR_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const MAX_VALIDATION_REPAIR_RETRIES: usize = 3;
const NON_PROPOSAL_REPAIR_FEEDBACK: &str = "The previous repair response did not include corrected source. Return kind=proposal with the complete corrected file.";
const PROVIDER_RESPONSE_REPAIR_FEEDBACK: &str = "The previous provider response contained no usable text. Return a complete source proposal as valid JSON.";

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ConversationRole {
    User,
    Assistant,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ConversationMessage {
    pub id: String,
    pub role: ConversationRole,
    pub text: String,
    #[serde(default, skip_serializing)]
    pub pending_accumulation: Option<PendingProposalAccumulation>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PendingProposalAccumulation {
    pub request: String,
    pub revision_candidate: String,
    pub locale: String,
    pub target_file: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OperationRequest {
    pub protocol_version: String,
    pub session_id: String,
    pub request_id: String,
    pub locale: String,
    pub message: String,
    #[serde(default)]
    pub editor_snapshot: Option<EditorSnapshot>,
    /// Previous pending proposal source, supplied only when the user asks to revise it.
    #[serde(default)]
    pub revision_candidate: Option<String>,
    /// Loaded by the API from the persisted session transcript, never trusted from the client.
    #[serde(skip)]
    pub conversation_history: Vec<ConversationMessage>,
    /// Set only by the agent after resolving a persisted accumulation question.
    #[serde(skip)]
    pub accumulation_decision: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EditorSnapshot {
    pub workspace_revision: String,
    pub files: Vec<EditorFile>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EditorFile {
    pub path: String,
    pub content: String,
    pub sha256: String,
    pub monaco_version: u64,
    pub dirty: bool,
}

pub struct WorkflowOutcome {
    pub status: &'static str,
    pub stage: &'static str,
    pub result: Option<Value>,
    pub error: Option<OperationErrorRow>,
}

pub async fn run(
    config: Arc<Config>,
    store: Store,
    memory_agent: MemoryAgent,
    operation_id: String,
    request: OperationRequest,
    mut cancellation: watch::Receiver<bool>,
) -> WorkflowOutcome {
    let task = async {
        store.mark_running(&operation_id)?;
        store.update_stage(&operation_id, "status", 5)?;
        let mut status_tasks = JoinSet::new();
        subagents::status::spawn_read(
            &mut status_tasks,
            config.master.clone(),
            request.locale.clone(),
        );
        let current_backtest = tokio::select! {
            _ = cancellation.changed() => {
                return Ok(WorkflowOutcome::failed(
                    "cancelled",
                    localize(&request.locale, "Operation cancelled."),
                    false,
                ));
            }
            result = status_tasks.join_next() => {
                match result {
                    Some(Ok(Ok(state))) => Some(state),
                    Some(Ok(Err(_))) | Some(Err(_)) | None => None,
                }
            }
        };

        if let Some(pending) = latest_pending_accumulation(&request.conversation_history) {
            let Some(keep_previous) = classify_accumulation_reply(&request.message) else {
                return Ok(accumulation_question_outcome(&pending));
            };
            let mut resolved_request = request.clone();
            resolved_request.message = pending.request.clone();
            resolved_request.locale = pending.locale.clone();
            resolved_request.revision_candidate =
                keep_previous.then(|| pending.revision_candidate.clone());
            resolved_request.accumulation_decision = Some(keep_previous);
            return run_generation(
                &config,
                &store,
                &memory_agent,
                &operation_id,
                &resolved_request,
                current_backtest.as_ref(),
                &mut cancellation,
            )
            .await;
        }

        if request.revision_candidate.is_some() {
            return run_generation(
                &config,
                &store,
                &memory_agent,
                &operation_id,
                &request,
                current_backtest.as_ref(),
                &mut cancellation,
            )
            .await;
        }

        store.update_stage(&operation_id, "interpret", 10)?;
        let mut intent_tasks = JoinSet::new();
        subagents::intent::spawn_analysis(
            &mut intent_tasks,
            config.clone(),
            request.locale.clone(),
            request.message.clone(),
            request.conversation_history.clone(),
        );
        let analysis = tokio::select! {
            _ = cancellation.changed() => {
                return Ok(WorkflowOutcome::failed(
                    "cancelled",
                    localize(&request.locale, "Operation cancelled."),
                    false,
                ));
            }
            result = intent_tasks.join_next() => {
                match result {
                    Some(Ok(analysis)) => analysis,
                    Some(Err(_)) | None => {
                        return Ok(WorkflowOutcome::failed(
                            "intent_subagent_failed",
                            localize(&request.locale, "Could not interpret the request."),
                            true,
                        ));
                    }
                }
            }
        };
        store.update_stage(&operation_id, "plan", 20)?;

        match analysis {
            IntentAnalysis::BacktestStatus => match current_backtest {
                Some(state) => Ok(message_outcome(state.summary)),
                None => Ok(WorkflowOutcome::failed(
                    "master_unavailable",
                    if request.locale.to_lowercase().starts_with("es") {
                        "No pude consultar el estado actual del backtest en Master.".to_owned()
                    } else {
                        "Could not read the current backtest status from Master.".to_owned()
                    },
                    true,
                )),
            },
            IntentAnalysis::Playback(action) => {
                run_playback(
                    &config,
                    &store,
                    &operation_id,
                    &request,
                    action,
                    &mut cancellation,
                )
                .await
            }
            IntentAnalysis::IndicatorAssistant => {
                let requested_timeframes = backtest_status::requested_timeframes(&request.message);
                if let Some(question) = backtest_status::timeframe_clarification(
                    &request.locale,
                    &requested_timeframes,
                    current_backtest.as_ref(),
                ) {
                    return Ok(message_outcome(question));
                }
                if request.editor_snapshot.as_ref().is_some_and(|snapshot| {
                    source_kind_for_snapshot(&snapshot.files) == Some(SourceKind::Strategy)
                }) && let Some(question) = backtest_status::ema_clarification(
                    &request.locale,
                    &request.message,
                    current_backtest.as_ref(),
                ) {
                    return Ok(message_outcome(question));
                }
                run_generation(
                    &config,
                    &store,
                    &memory_agent,
                    &operation_id,
                    &request,
                    current_backtest.as_ref(),
                    &mut cancellation,
                )
                .await
            }
            IntentAnalysis::Clarification => Ok(playback_clarification(&request.locale)),
        }
    };

    match tokio::time::timeout(
        Duration::from_secs(config.agent.operation_timeout_seconds),
        task,
    )
    .await
    {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(error)) => WorkflowOutcome::failed(
            "workflow_failed",
            localize(&request.locale, &format!("Operation failed: {error:#}")),
            false,
        ),
        Err(_) => WorkflowOutcome::failed(
            "operation_timeout",
            localize(
                &request.locale,
                "The operation exceeded its time limit and was cancelled.",
            ),
            true,
        ),
    }
}

fn message_outcome(message: String) -> WorkflowOutcome {
    WorkflowOutcome {
        status: "completed",
        stage: "completed",
        result: Some(json!({"kind": "message", "message": message})),
        error: None,
    }
}

fn generation_backtest_context(state: &CurrentBacktestState) -> String {
    let timeframes = state.configured_timeframes.as_ref().map_or_else(
        || "Configured indicator timeframes are unknown.".to_owned(),
        |timeframes| {
            format!(
                "Configured indicator timeframes: {}.",
                timeframes.join(", ")
            )
        },
    );
    let indicators = state.configured_indicators.as_ref().map_or_else(
        || "The active revision's indicator inventory is unknown.".to_owned(),
        |indicators| {
            if indicators.is_empty() {
                "Indicators configured in the active revision: none.".to_owned()
            } else {
                let entries = indicators
                    .iter()
                    .map(|indicator| format!("{} ({})", indicator.name, indicator.timeframe))
                    .collect::<Vec<_>>()
                    .join(", ");
                format!("Indicators configured in the active revision: {entries}.")
            }
        },
    );
    format!("{timeframes} {indicators}")
}

async fn run_playback(
    config: &Config,
    store: &Store,
    operation_id: &str,
    request: &OperationRequest,
    action: PlaybackAction,
    cancellation: &mut watch::Receiver<bool>,
) -> Result<WorkflowOutcome> {
    store.update_stage(operation_id, "playback", 35)?;
    let action = match action.resolve_batch_percent() {
        Ok(action) => action,
        Err(message) => {
            return Ok(WorkflowOutcome::failed(
                "invalid_batch_percentage",
                localize(&request.locale, message),
                false,
            ));
        }
    };
    if let PlaybackAction::Speed(speed) = &action
        && !(1..=100).contains(speed)
    {
        return Ok(WorkflowOutcome::failed(
            "invalid_speed",
            localize(&request.locale, "Speed must be between 1 and 100."),
            false,
        ));
    }
    if let PlaybackAction::Batch(batch) = &action
        && !(1..=100_000).contains(batch)
    {
        return Ok(WorkflowOutcome::failed(
            "invalid_batch_size",
            localize(&request.locale, "Batch size must be between 1 and 100000."),
            false,
        ));
    }
    // The subagent performs only the validated action and returns success only
    // after Master has accepted it.
    let mut tasks = JoinSet::new();
    subagents::playback::spawn_execute(
        &mut tasks,
        config.master.clone(),
        action,
        request.locale.clone(),
        config.agent.max_transient_retries,
    );
    tokio::select! {
        _ = cancellation.changed() => {
            Ok(WorkflowOutcome::failed("cancelled", localize(&request.locale, "Operation cancelled."), false))
        }
        result = tasks.join_next() => {
            let result = match result {
                Some(Ok(result)) => result,
                Some(Err(_)) | None => Err(anyhow::anyhow!("playback subagent task failed")),
            };
            match result {
                Ok(outcome) => {
                    let mut playback = json!({
                        "action": outcome.action,
                        "success": outcome.success,
                        "message": outcome.message,
                    });
                    if let Some(speed) = outcome.speed {
                        playback["speed"] = json!(speed);
                    }
                    if let Some(batch_size) = outcome.batch_size {
                        playback["batch_size"] = json!(batch_size);
                    }
                    let message = playback["message"].as_str().unwrap_or_default().to_owned();
                    let result = json!({"kind": "playback", "message": message, "playback": playback});
                    Ok(WorkflowOutcome {
                        status: "completed",
                        stage: "completed",
                        result: Some(result),
                        error: None,
                    })
                }
                Err(error) => Ok(WorkflowOutcome::failed(
                    "master_rejected",
                    localize(&request.locale, &format!("Master did not confirm the requested action: {error}")),
                    true,
                )),
            }
        }
    }
}

fn playback_clarification(locale: &str) -> WorkflowOutcome {
    let message = if locale.to_lowercase().starts_with("es") {
        "Detecté una solicitud de reproducción, pero no pude interpretar el control o su valor. Aclara la acción y el valor; por ejemplo, «batch 1000» o «velocidad 20»."
    } else {
        "I detected a playback request, but could not interpret its control or value. Please clarify the action and value, for example “batch 1000” or “speed 20”."
    };
    WorkflowOutcome {
        status: "completed",
        stage: "completed",
        result: Some(json!({"kind": "message", "message": message})),
        error: None,
    }
}

async fn run_generation(
    config: &Config,
    store: &Store,
    memory_agent: &MemoryAgent,
    operation_id: &str,
    request: &OperationRequest,
    current_backtest: Option<&CurrentBacktestState>,
    cancellation: &mut watch::Receiver<bool>,
) -> Result<WorkflowOutcome> {
    if config.active_profile == "production_mock" {
        return Ok(WorkflowOutcome::failed(
            "real_generation_not_configured",
            localize(
                &request.locale,
                "Real generation is not configured in the production mock profile.",
            ),
            false,
        ));
    }
    if !config.profiles.development.remote_generation_enabled {
        return Ok(WorkflowOutcome::failed(
            "generation_disabled",
            localize(
                &request.locale,
                "Remote generation is disabled by deployment configuration.",
            ),
            false,
        ));
    }
    if contains_secret_material(&request.message) {
        return Ok(WorkflowOutcome::failed(
            "possible_secret_in_request",
            localize(
                &request.locale,
                "A likely credential was detected; the request was not sent to a remote provider.",
            ),
            false,
        ));
    }
    if request
        .conversation_history
        .iter()
        .any(|message| contains_secret_material(&message.text))
    {
        return Ok(WorkflowOutcome::failed(
            "possible_secret_in_conversation",
            localize(
                &request.locale,
                "A likely credential was detected in the conversation history; it was not sent to a remote provider.",
            ),
            false,
        ));
    }
    if request
        .revision_candidate
        .as_deref()
        .is_some_and(contains_secret_material)
    {
        return Ok(WorkflowOutcome::failed(
            "possible_secret_in_candidate",
            localize(
                &request.locale,
                "A likely credential was detected in the previous proposal; it was not sent for revision.",
            ),
            false,
        ));
    }
    let Some(snapshot) = request.editor_snapshot.as_ref() else {
        return Ok(WorkflowOutcome::failed(
            "editor_snapshot_required",
            localize(
                &request.locale,
                "Open the source file to edit and provide its current snapshot before requesting a proposal.",
            ),
            false,
        ));
    };
    if !validate_sha256(&snapshot.workspace_revision) {
        return Ok(WorkflowOutcome::failed(
            "invalid_editor_snapshot",
            localize(&request.locale, "The editor workspace revision is invalid."),
            false,
        ));
    }
    let Some(source_kind) = source_kind_for_snapshot(&snapshot.files) else {
        return Ok(WorkflowOutcome::failed(
            "source_file_required",
            localize(
                &request.locale,
                "Provide the source file to edit. For strategy requests, include indicators.ts as read-only context.",
            ),
            false,
        ));
    };
    let Some(file) = snapshot
        .files
        .iter()
        .find(|file| file.path == source_kind.path())
    else {
        return Ok(WorkflowOutcome::failed(
            "source_file_required",
            localize(
                &request.locale,
                "The editor snapshot must include the source file being edited.",
            ),
            false,
        ));
    };
    for snapshot_file in &snapshot.files {
        if snapshot_file.content.len() > config.knowledge.max_source_bytes_per_file
            || !validate_sha256(&snapshot_file.sha256)
            || sha256_hex(snapshot_file.content.as_bytes()) != snapshot_file.sha256
            || snapshot_file.monaco_version == 0
        {
            return Ok(WorkflowOutcome::failed(
                "invalid_editor_snapshot",
                localize(
                    &request.locale,
                    "An editor source snapshot failed its integrity checks.",
                ),
                false,
            ));
        }
        if contains_secret_material(&snapshot_file.content) {
            return Ok(WorkflowOutcome::failed(
                "possible_secret_in_source",
                localize(
                    &request.locale,
                    "A likely credential was detected in the editor source; it was not sent.",
                ),
                false,
            ));
        }
    }
    if request.revision_candidate.is_some() && request.accumulation_decision.is_none() {
        return Ok(accumulation_confirmation_outcome(request, source_kind));
    }

    let companion_indicators = if source_kind == SourceKind::Strategy {
        snapshot
            .files
            .iter()
            .find(|snapshot_file| snapshot_file.path == "indicators.ts")
            .map(|snapshot_file| snapshot_file.content.clone())
    } else {
        None
    };
    store.update_stage(operation_id, "knowledge", 25)?;
    let engine_revision = match knowledge::ensure_index_current(store) {
        Ok(revision) => Some(revision),
        Err(_) => {
            eprintln!("local Engine knowledge refresh failed; excluding Engine source references");
            None
        }
    };
    let engine_strategy_contract = if source_kind == SourceKind::Strategy {
        match knowledge::engine_strategy_contract() {
            Ok(contract) if !contains_secret_material(&contract) => {
                eprintln!(
                    "authoritative strategy contract loaded: request_id={} source=bin/engine/src/strategy/strategy.ts bytes={} sha256={}",
                    request.request_id,
                    contract.len(),
                    sha256_hex(contract.as_bytes())
                );
                Some(contract)
            }
            Ok(_) => {
                eprintln!(
                    "authoritative strategy contract rejected: request_id={} reason=possible_secret",
                    request.request_id
                );
                return Ok(WorkflowOutcome::failed(
                    "engine_contract_unavailable",
                    if request.locale.to_lowercase().starts_with("es") {
                        "No se pudo cargar de forma segura el contrato de estrategias del Engine."
                            .to_owned()
                    } else {
                        "The Engine strategy contract could not be loaded safely.".to_owned()
                    },
                    true,
                ));
            }
            Err(error) => {
                eprintln!(
                    "authoritative strategy contract unavailable: request_id={} detail={}",
                    request.request_id,
                    safe_log_detail(&format!("{error:#}"))
                );
                return Ok(WorkflowOutcome::failed(
                    "engine_contract_unavailable",
                    if request.locale.to_lowercase().starts_with("es") {
                        "No se pudo cargar el contrato de estrategias del Engine; no se generó código."
                            .to_owned()
                    } else {
                        "The Engine strategy contract is unavailable; no code was generated."
                            .to_owned()
                    },
                    true,
                ));
            }
        }
    } else {
        None
    };
    let fragments = store.search_knowledge_at_engine_revision(
        &request.message,
        config.knowledge.max_retrieved_fragments,
        config.knowledge.max_fragment_bytes,
        engine_revision.as_deref(),
    )?;
    let mut fragments: Vec<String> = fragments
        .into_iter()
        .filter(|fragment| !contains_secret_material(fragment))
        .collect();
    match subagents::engine_architecture::current_summary(store) {
        Ok(Some((source_hash, summary))) => {
            fragments.truncate(config.knowledge.max_retrieved_fragments.saturating_sub(1));
            fragments.insert(
                0,
                format!("[Engine architecture summary; source SHA-256 {source_hash}]\n{summary}"),
            );
        }
        Ok(None) => {}
        Err(_) => {
            eprintln!(
                "Engine architecture summary is unavailable; using retrieved source fragments"
            )
        }
    }
    let memories = memory_agent
        .retrieve(&config.memory, &request.message)
        .await;
    // Resolve the selected provider credential only after the request, source
    // snapshot, and secret checks have passed.
    let providers = config.profiles.development.chat_providers();
    let Some(primary_provider) = providers.first() else {
        let credential = if config.profiles.development.provider == "opencode" {
            "OPENCODE_API_KEY"
        } else {
            "OPENROUTER_API_KEY"
        };
        return Ok(WorkflowOutcome::failed(
            "provider_not_configured",
            localize(
                &request.locale,
                &format!("The selected chat provider is not configured; set {credential}."),
            ),
            false,
        ));
    };
    let request_id = request.request_id.clone();
    let locale = request.locale.clone();
    let message = request.message.clone();
    let workspace_revision = snapshot.workspace_revision.clone();
    let base_content = file.content.clone();
    let base_content_hash = file.sha256.clone();
    let monaco_version = file.monaco_version;
    let max_response_bytes = config.agent.max_provider_response_bytes;
    let max_context_tokens = primary_provider.max_context_tokens;
    let mut candidate_content = base_content.clone();
    let mut repair_feedback = Vec::new();
    let mut validation_attempt = 0usize;
    let repair_deadline = tokio::time::Instant::now() + VALIDATION_REPAIR_TIMEOUT;

    loop {
        if tokio::time::Instant::now() >= repair_deadline {
            eprintln!(
                "automatic code repair stopped: request_id={} reason=deadline generation_attempts={}",
                request_id,
                validation_attempt.saturating_add(1)
            );
            return Ok(validation_repair_timeout(&request.locale));
        }
        if validation_attempt > MAX_VALIDATION_REPAIR_RETRIES {
            log_repair_exhausted(&request_id, validation_attempt, "loop_guard");
            return Ok(validation_repair_exhausted(&request.locale));
        }
        if contains_secret_material(&candidate_content) {
            return Ok(WorkflowOutcome::failed(
                "possible_secret_in_candidate",
                localize(
                    &request.locale,
                    "A likely credential was detected in the generated candidate; it was not validated or sent for another repair.",
                ),
                false,
            ));
        }
        store.update_stage(
            operation_id,
            if repair_feedback.is_empty() {
                "provider"
            } else {
                "repairing"
            },
            (50 + validation_attempt.saturating_mul(15).min(45)) as u8,
        )?;
        let generation_attempt = validation_attempt.saturating_add(1);
        eprintln!(
            "code generation started: request_id={} generation_attempt={} source={} repair_feedback_count={} context_fragments={} memories={} history_messages={} engine_contract_bytes={} current_candidate_bytes={} current_candidate_sha256={}",
            request_id,
            generation_attempt,
            source_kind.path(),
            repair_feedback.len(),
            fragments.len(),
            memories.len(),
            request.conversation_history.len(),
            engine_strategy_contract.as_ref().map_or(0, String::len),
            candidate_content.len(),
            sha256_hex(candidate_content.as_bytes())
        );
        let mut tasks = JoinSet::new();
        subagents::coding::spawn_generate(
            &mut tasks,
            providers.clone(),
            request_id.clone(),
            generation_attempt,
            source_kind,
            locale.clone(),
            current_backtest.map_or_else(
                || "The current backtest state could not be queried.".to_owned(),
                generation_backtest_context,
            ),
            message.clone(),
            request.conversation_history.clone(),
            workspace_revision.clone(),
            base_content.clone(),
            base_content_hash.clone(),
            monaco_version,
            companion_indicators.clone(),
            engine_strategy_contract.clone(),
            candidate_content.clone(),
            if validation_attempt == 0 {
                request.revision_candidate.clone()
            } else {
                None
            },
            if validation_attempt == 0 {
                request.accumulation_decision
            } else {
                None
            },
            repair_feedback.clone(),
            fragments.clone(),
            memories.clone(),
            max_response_bytes,
            max_context_tokens,
        );
        let generated = tokio::select! {
            _ = tokio::time::sleep_until(repair_deadline) => {
                return Ok(validation_repair_timeout(&request.locale));
            }
            _ = cancellation.changed() => {
                return Ok(WorkflowOutcome::failed(
                    "cancelled",
                    localize(&request.locale, "Operation cancelled."),
                    false,
                ));
            }
            generated = tasks.join_next() => {
                match generated {
                    Some(Ok(Ok(generated))) => generated,
                    Some(Ok(Err(error))) if queue_provider_repair(&error, &mut repair_feedback) => {
                        eprintln!(
                            "code generation repair queued: request_id={} generation_attempt={} failure_code={} retryable={} feedback_count={}",
                            request_id,
                            generation_attempt,
                            error.code,
                            error.retryable,
                            repair_feedback.len()
                        );
                        if error.code == "provider_response_invalid"
                            || error.code == "provider_output_invalid"
                        {
                            store.update_stage(
                                operation_id,
                                "repairing",
                                (50 + validation_attempt.saturating_mul(15).min(45)) as u8,
                            )?;
                        }
                        validation_attempt = validation_attempt.saturating_add(1);
                        if validation_attempt > MAX_VALIDATION_REPAIR_RETRIES {
                            log_repair_exhausted(&request_id, validation_attempt, "provider_response");
                            return Ok(validation_repair_exhausted(&request.locale));
                        }
                        if let Some(outcome) = wait_before_validation_repair(
                            repair_deadline,
                            cancellation,
                            validation_attempt,
                            &request.locale,
                        )
                        .await
                        {
                            return Ok(outcome);
                        }
                        continue;
                    }
                    Some(Ok(Err(error))) => {
                        eprintln!(
                            "code generation failed: request_id={} generation_attempt={} failure_code={} retryable={}",
                            request_id,
                            generation_attempt,
                            error.code,
                            error.retryable
                        );
                        return Ok(provider_failure(&request.locale, error));
                    }
                    Some(Err(error)) => {
                        eprintln!(
                            "coding subagent failed: request_id={} generation_attempt={} detail={}",
                            request_id,
                            generation_attempt,
                            safe_log_detail(&error.to_string())
                        );
                        return Ok(WorkflowOutcome::failed(
                            "coding_subagent_failed",
                            localize(&request.locale, "The code assistant could not complete the request."),
                            true,
                        ));
                    }
                    None => {
                        eprintln!(
                            "coding subagent returned no result: request_id={} generation_attempt={}",
                            request_id, generation_attempt
                        );
                        return Ok(WorkflowOutcome::failed(
                            "coding_subagent_failed",
                            localize(&request.locale, "The code assistant could not complete the request."),
                            true,
                        ));
                    }
                }
            }
        };

        let generated_candidate = generated.candidate_content.as_deref().unwrap_or_default();
        eprintln!(
            "code generation parsed: request_id={} generation_attempt={} provider={} model={} response_kind={} proposal={} candidate_bytes={} candidate_sha256={}",
            request_id,
            generation_attempt,
            generated.provider_id,
            generated.model_id,
            if generated.proposal.is_some() {
                "proposal"
            } else {
                "message"
            },
            generated.proposal.is_some(),
            generated_candidate.len(),
            if generated_candidate.is_empty() {
                "none".to_owned()
            } else {
                sha256_hex(generated_candidate.as_bytes())
            }
        );
        store.update_operation_provider(
            operation_id,
            generated.provider_id,
            &generated.model_id,
            &format!("{}.chat-completions.v1", generated.provider_id),
        )?;

        if generated.proposal.is_none() && queue_non_proposal_repair(&mut repair_feedback) {
            eprintln!(
                "code generation repair queued: request_id={} generation_attempt={} reason=no_proposal feedback_count={}",
                request_id,
                generation_attempt,
                repair_feedback.len()
            );
            validation_attempt = validation_attempt.saturating_add(1);
            if validation_attempt > MAX_VALIDATION_REPAIR_RETRIES {
                log_repair_exhausted(&request_id, validation_attempt, "no_proposal");
                return Ok(validation_repair_exhausted(&request.locale));
            }
            if let Some(outcome) = wait_before_validation_repair(
                repair_deadline,
                cancellation,
                validation_attempt,
                &request.locale,
            )
            .await
            {
                return Ok(outcome);
            }
            continue;
        }
        let Some(proposal) = generated.proposal else {
            return Ok(WorkflowOutcome {
                status: "completed",
                stage: "completed",
                result: Some(json!({
                    "kind": "message",
                    "message": generated.message,
                })),
                error: None,
            });
        };
        let Some(next_candidate) = generated.candidate_content else {
            return Ok(WorkflowOutcome::failed(
                "provider_output_invalid",
                localize(
                    &request.locale,
                    "The code assistant returned a proposal without candidate source.",
                ),
                false,
            ));
        };
        if next_candidate.len() > config.knowledge.max_source_bytes_per_file {
            return Ok(WorkflowOutcome::failed(
                "provider_output_invalid",
                localize(
                    &request.locale,
                    "The generated source exceeds the configured source size limit.",
                ),
                false,
            ));
        }
        if contains_secret_material(&next_candidate) {
            return Ok(WorkflowOutcome::failed(
                "possible_secret_in_candidate",
                localize(
                    &request.locale,
                    "A likely credential was detected in the generated candidate; it was not validated or sent for another repair.",
                ),
                false,
            ));
        }

        store.update_stage(
            operation_id,
            "engine_validation",
            (60 + validation_attempt.saturating_mul(15).min(38)) as u8,
        )?;
        let candidate_sha256 = sha256_hex(next_candidate.as_bytes());
        let validation_started = Instant::now();
        eprintln!(
            "engine candidate validation started: request_id={} generation_attempt={} source={} revision={} candidate_bytes={} candidate_sha256={} indicators_bytes={}",
            request_id,
            generation_attempt,
            source_kind.path(),
            workspace_revision,
            next_candidate.len(),
            candidate_sha256,
            companion_indicators.as_ref().map_or(0, String::len)
        );
        let validation = tokio::select! {
            _ = tokio::time::sleep_until(repair_deadline) => {
                eprintln!(
                    "engine candidate validation interrupted: request_id={} generation_attempt={} reason=deadline",
                    request_id, generation_attempt
                );
                return Ok(validation_repair_timeout(&request.locale));
            }
            _ = cancellation.changed() => {
                eprintln!(
                    "engine candidate validation interrupted: request_id={} generation_attempt={} reason=cancelled",
                    request_id, generation_attempt
                );
                return Ok(WorkflowOutcome::failed(
                    "cancelled",
                    localize(&request.locale, "Operation cancelled."),
                    false,
                ));
            }
            validation = engine_validation::validate_candidate(
                &config.engine,
                &workspace_revision,
                source_kind,
                &next_candidate,
                companion_indicators.as_deref(),
            ) => validation,
        };
        let validation = match validation {
            Ok(validation) => {
                log_engine_validation_result(
                    &request_id,
                    generation_attempt,
                    source_kind,
                    &next_candidate,
                    &validation,
                    validation_started.elapsed(),
                );
                validation
            }
            Err(error) => {
                eprintln!(
                    "engine candidate validation request failed: request_id={} generation_attempt={} elapsed_ms={} detail={}",
                    request_id,
                    generation_attempt,
                    validation_started.elapsed().as_millis(),
                    safe_log_detail(&format!("{error:#}"))
                );
                let message = if request.locale.to_lowercase().starts_with("es") {
                    format!("No se pudo completar la validación del Engine: {error:#}")
                } else {
                    format!("Engine validation could not be completed: {error:#}")
                };
                return Ok(WorkflowOutcome::failed(
                    "engine_validation_unavailable",
                    message,
                    true,
                ));
            }
        };
        if validation.valid {
            let message = if source_kind == SourceKind::Strategy {
                if request.locale.to_lowercase().starts_with("es") {
                    format!(
                        "{}\nLa estrategia pasó la comprobación estática de TypeScript. Revisa el código; después de aplicarla, ejecuta un backtest para comprobar su comportamiento. ¿Quieres que la aplique?",
                        proposal.summary
                    )
                } else {
                    format!(
                        "{}\nThe strategy passed the Engine's static TypeScript check. Review the code, then run a backtest after applying it to verify behavior. Do you want me to apply it?",
                        proposal.summary
                    )
                }
            } else {
                if request.locale.to_lowercase().starts_with("es") {
                    format!(
                        "{}\nEl código pasó la comprobación estática de TypeScript. Revisa la vista previa antes de aplicarlo. ¿Quieres que lo aplique?",
                        proposal.summary
                    )
                } else {
                    format!(
                        "{}\nThe code passed the Engine's static TypeScript check. Review the preview before applying it. Do you want me to apply it?",
                        proposal.summary
                    )
                }
            };
            let value = json!({
                "kind": "proposal",
                "message": message,
                "proposal": proposal,
                "generated_code": next_candidate,
                "base_content": base_content,
                "request_text": message,
            });
            return Ok(WorkflowOutcome {
                status: "awaiting_user",
                stage: "awaiting_user",
                result: Some(value),
                error: None,
            });
        }

        if validation.errors.is_empty()
            || validation
                .errors
                .iter()
                .any(|error| contains_secret_material(error))
        {
            return Ok(WorkflowOutcome::failed(
                "engine_validation_failed",
                localize(
                    &request.locale,
                    "Engine rejected the source but returned diagnostics that cannot be safely used for an automatic repair.",
                ),
                false,
            ));
        }
        let other_path = match source_kind {
            SourceKind::Indicator => "strategy.ts",
            SourceKind::Strategy => "indicators.ts",
        };
        if validation
            .errors
            .iter()
            .any(|error| error.contains(other_path) || error.starts_with("Aggregator:"))
        {
            eprintln!(
                "automatic code repair stopped: request_id={} generation_attempt={} reason=diagnostics_outside_proposed_file diagnostic_count={}",
                request_id,
                generation_attempt,
                validation.errors.len()
            );
            return Ok(WorkflowOutcome::failed(
                "workspace_validation_failed",
                localize(
                    &request.locale,
                    "Engine found validation errors outside the proposed file; fix the companion source or timeframe configuration before requesting another proposal.",
                ),
                false,
            ));
        }
        eprintln!(
            "code generation repair queued: request_id={} generation_attempt={} reason=engine_validation diagnostic_count={} next_repair={}",
            request_id,
            generation_attempt,
            validation.errors.len(),
            validation_attempt.saturating_add(1)
        );
        candidate_content = next_candidate;
        repair_feedback = validation.errors;
        validation_attempt = validation_attempt.saturating_add(1);
        if validation_attempt > MAX_VALIDATION_REPAIR_RETRIES {
            log_repair_exhausted(&request_id, validation_attempt, "engine_validation");
            return Ok(validation_repair_exhausted(&request.locale));
        }
        if let Some(outcome) = wait_before_validation_repair(
            repair_deadline,
            cancellation,
            validation_attempt,
            &request.locale,
        )
        .await
        {
            return Ok(outcome);
        }
    }
}

async fn wait_before_validation_repair(
    deadline: tokio::time::Instant,
    cancellation: &mut watch::Receiver<bool>,
    retry_number: usize,
    locale: &str,
) -> Option<WorkflowOutcome> {
    let delay = validation_repair_delay(retry_number);
    tokio::select! {
        _ = tokio::time::sleep_until(deadline) => Some(validation_repair_timeout(locale)),
        _ = cancellation.changed() => Some(WorkflowOutcome::failed(
            "cancelled",
            localize(locale, "Operation cancelled."),
            false,
        )),
        _ = tokio::time::sleep(delay) => None,
    }
}

fn validation_repair_delay(retry_number: usize) -> Duration {
    Duration::from_secs(1u64 << retry_number.saturating_sub(1).min(2))
}

fn validation_repair_timeout(locale: &str) -> WorkflowOutcome {
    WorkflowOutcome::failed(
        "validation_repair_timeout",
        localize(
            locale,
            "The Engine validation repair loop reached its five-minute limit without a valid proposal.",
        ),
        true,
    )
}

fn validation_repair_exhausted(locale: &str) -> WorkflowOutcome {
    WorkflowOutcome::failed(
        "validation_repair_limit",
        localize(
            locale,
            "Automatic repair stopped after three attempts. Review the Engine diagnostics and refine the request before trying again.",
        ),
        false,
    )
}

const MAX_LOGGED_ENGINE_DIAGNOSTICS: usize = 20;
const MAX_LOGGED_DIAGNOSTIC_BYTES: usize = 1_024;
const MAX_LOGGED_DIAGNOSTIC_OUTPUT_BYTES: usize = 1_088;

fn log_engine_validation_result(
    request_id: &str,
    generation_attempt: usize,
    source_kind: SourceKind,
    candidate: &str,
    validation: &engine_validation::ValidationResult,
    elapsed: Duration,
) {
    eprintln!(
        "engine candidate validation completed: request_id={} generation_attempt={} source={} valid={} elapsed_ms={} candidate_bytes={} candidate_sha256={} diagnostic_count={}",
        request_id,
        generation_attempt,
        source_kind.path(),
        validation.valid,
        elapsed.as_millis(),
        candidate.len(),
        sha256_hex(candidate.as_bytes()),
        validation.errors.len()
    );

    for (index, diagnostic) in validation
        .errors
        .iter()
        .take(MAX_LOGGED_ENGINE_DIAGNOSTICS)
        .enumerate()
    {
        eprintln!(
            "engine validation diagnostic: request_id={} generation_attempt={} index={} detail={}",
            request_id,
            generation_attempt,
            index + 1,
            safe_log_detail(diagnostic)
        );
    }

    if validation.errors.len() > MAX_LOGGED_ENGINE_DIAGNOSTICS {
        eprintln!(
            "engine validation diagnostics omitted: request_id={} generation_attempt={} omitted_count={}",
            request_id,
            generation_attempt,
            validation.errors.len() - MAX_LOGGED_ENGINE_DIAGNOSTICS
        );
    }
}

fn log_repair_exhausted(request_id: &str, generation_attempts: usize, reason: &str) {
    eprintln!(
        "automatic code repair stopped: request_id={} reason={} generation_attempts={} max_repairs={}",
        request_id, reason, generation_attempts, MAX_VALIDATION_REPAIR_RETRIES
    );
}

fn safe_log_detail(value: &str) -> String {
    if contains_secret_material(value) {
        return "\"<redacted: possible secret material>\"".to_owned();
    }

    let mut end = value.len().min(MAX_LOGGED_DIAGNOSTIC_BYTES);
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    let input_truncated = end < value.len();
    let mut detail = format!("{:?}", &value[..end]);
    let mut output_end = detail
        .len()
        .min(MAX_LOGGED_DIAGNOSTIC_OUTPUT_BYTES.saturating_sub(16));
    while !detail.is_char_boundary(output_end) {
        output_end -= 1;
    }
    let output_truncated = output_end < detail.len();
    if output_truncated {
        detail.truncate(output_end);
    }
    let truncated = input_truncated || output_truncated;
    if truncated {
        detail.push_str(" [truncated]");
    }
    detail
}

fn queue_provider_repair(error: &ProviderError, repair_feedback: &mut Vec<String>) -> bool {
    let malformed_response = matches!(
        error.code,
        "provider_response_invalid" | "provider_output_invalid"
    );
    if !error.retryable && !malformed_response {
        return false;
    }

    if malformed_response
        && !repair_feedback
            .iter()
            .any(|item| item == PROVIDER_RESPONSE_REPAIR_FEEDBACK)
    {
        repair_feedback.push(PROVIDER_RESPONSE_REPAIR_FEEDBACK.to_owned());
    }
    true
}

fn queue_non_proposal_repair(repair_feedback: &mut Vec<String>) -> bool {
    if repair_feedback.is_empty() {
        return false;
    }
    if !repair_feedback
        .iter()
        .any(|item| item == NON_PROPOSAL_REPAIR_FEEDBACK)
    {
        repair_feedback.push(NON_PROPOSAL_REPAIR_FEEDBACK.to_owned());
    }
    true
}

fn latest_pending_accumulation(
    history: &[ConversationMessage],
) -> Option<PendingProposalAccumulation> {
    let message = history.last()?;
    if !matches!(message.role, ConversationRole::Assistant) {
        return None;
    }
    let pending = message.pending_accumulation.as_ref()?;
    if pending.request.trim().is_empty()
        || pending.request.len() > 16_384
        || pending.revision_candidate.trim().is_empty()
        || pending.revision_candidate.len() > 262_144
        || pending.locale.len() < 2
        || pending.locale.len() > 64
        || !matches!(
            pending.target_file.as_str(),
            "indicators.ts" | "strategy.ts"
        )
    {
        return None;
    }
    Some(pending.clone())
}

fn classify_accumulation_reply(message: &str) -> Option<bool> {
    let normalized = message
        .trim()
        .to_lowercase()
        .trim_matches(|character: char| {
            character.is_ascii_punctuation() || matches!(character, '¿' | '¡')
        })
        .trim()
        .to_owned();
    match normalized.as_str() {
        "yes" | "y" | "yeah" | "yep" | "sí" | "si" | "oui" | "ja" | "sim" | "да" | "はい"
        | "是" | "نعم" => Some(true),
        "no" | "n" | "nope" | "no thanks" | "no gracias" | "non" | "nein" | "não" | "nao"
        | "нет" | "いいえ" | "不" | "لا" => Some(false),
        _ => None,
    }
}

fn accumulation_confirmation_outcome(
    request: &OperationRequest,
    source_kind: SourceKind,
) -> WorkflowOutcome {
    let pending = PendingProposalAccumulation {
        request: request.message.clone(),
        revision_candidate: request
            .revision_candidate
            .clone()
            .expect("accumulation confirmation requires a previous candidate"),
        locale: request.locale.clone(),
        target_file: source_kind.path().to_owned(),
    };
    accumulation_question_outcome(&pending)
}

fn accumulation_question_outcome(pending: &PendingProposalAccumulation) -> WorkflowOutcome {
    let message = if pending.locale.to_lowercase().starts_with("es") {
        "¿Quieres conservar la propuesta anterior y acumularla con esta nueva solicitud?"
    } else {
        "Do you want to keep the previous proposal and combine it with this new request?"
    };
    WorkflowOutcome {
        status: "completed",
        stage: "completed",
        result: Some(json!({
            "kind": "message",
            "message": message,
            "ui_preset": "yes_no",
            "target_file": pending.target_file,
            "pending_accumulation": pending,
        })),
        error: None,
    }
}

fn source_kind_for_snapshot(files: &[EditorFile]) -> Option<SourceKind> {
    match files {
        [file] if file.path == "indicators.ts" => Some(SourceKind::Indicator),
        [file] if file.path == "strategy.ts" => Some(SourceKind::Strategy),
        [first, second]
            if [first.path.as_str(), second.path.as_str()].contains(&"indicators.ts")
                && [first.path.as_str(), second.path.as_str()].contains(&"strategy.ts") =>
        {
            Some(SourceKind::Strategy)
        }
        _ => None,
    }
}

fn provider_failure(locale: &str, error: ProviderError) -> WorkflowOutcome {
    WorkflowOutcome::failed(
        error.code,
        localize(locale, &error.message),
        error.retryable,
    )
}

fn localize(locale: &str, english: &str) -> String {
    if locale.to_lowercase().starts_with("es") {
        match english {
            "Operation cancelled." => "Operación cancelada.".to_owned(),
            "Provide the source file to edit. For strategy requests, include indicators.ts as read-only context." => {
                "Indica el archivo que quieres editar. Para estrategias, incluye indicators.ts como contexto de solo lectura.".to_owned()
            }
            "An editor source snapshot failed its integrity checks." => {
                "La captura del código del editor no superó las comprobaciones de integridad.".to_owned()
            }
            "A likely credential was detected in the editor source; it was not sent." => {
                "Se detectó una posible credencial en el código del editor; no se envió.".to_owned()
            }
            "A likely credential was detected in the generated candidate; it was not validated or sent for another repair." => {
                "Se detectó una posible credencial en el código generado; no se validó ni se envió para otra corrección.".to_owned()
            }
            "A likely credential was detected in the previous proposal; it was not sent for revision." => {
                "Se detectó una posible credencial en la propuesta anterior; no se envió para corregirla.".to_owned()
            }
            "The code assistant returned a proposal without candidate source." => {
                "El asistente de código devolvió una propuesta sin código candidato.".to_owned()
            }
            "The Engine validation repair loop reached its five-minute limit without a valid proposal." => {
                "El ciclo de corrección de la validación del Engine alcanzó el límite de cinco minutos sin generar una propuesta válida.".to_owned()
            }
            "Automatic repair stopped after three attempts. Review the Engine diagnostics and refine the request before trying again." => {
                "La corrección automática se detuvo tras tres intentos. Revisa los diagnósticos del Engine y ajusta la solicitud antes de volver a intentarlo.".to_owned()
            }
            "The generated source exceeds the configured source size limit." => {
                "El código generado supera el límite de tamaño configurado.".to_owned()
            }
            "Engine rejected the source but returned diagnostics that cannot be safely used for an automatic repair." => {
                "El Engine rechazó el código, pero devolvió diagnósticos que no se pueden usar de forma segura para corregirlo automáticamente.".to_owned()
            }
            "Engine found validation errors outside the proposed file; fix the companion source or timeframe configuration before requesting another proposal." => {
                "El Engine encontró errores fuera del archivo propuesto; corrige el código de contexto o la configuración de timeframes antes de pedir otra propuesta.".to_owned()
            }
            "Speed must be between 1 and 100." => {
                "La velocidad debe estar entre 1 y 100.".to_owned()
            }
            "Batch size must be between 1 and 100000." => {
                "El tamaño del lote debe estar entre 1 y 100000.".to_owned()
            }
            "Batch percentage must be between 1 and 100." => {
                "El porcentaje del batch debe estar entre 1 y 100.".to_owned()
            }
            _ => english.to_owned(),
        }
    } else {
        english.to_owned()
    }
}

impl WorkflowOutcome {
    pub(crate) fn failed(code: &str, message: String, retryable: bool) -> Self {
        Self {
            status: if code == "cancelled" {
                "cancelled"
            } else {
                "failed"
            },
            stage: if code == "cancelled" {
                "cancelled"
            } else {
                "failed"
            },
            result: None,
            error: Some(OperationErrorRow {
                code: code.to_owned(),
                message,
                retryable,
            }),
        }
    }
}

pub fn validate_request(request: &OperationRequest, max_message_bytes: usize) -> Result<()> {
    if request.protocol_version != "1" {
        anyhow::bail!("unsupported protocol_version");
    }
    Uuid::parse_str(&request.session_id)
        .map_err(|_| anyhow::anyhow!("session_id must be a UUID"))?;
    Uuid::parse_str(&request.request_id)
        .map_err(|_| anyhow::anyhow!("request_id must be a UUID"))?;
    if request.locale.len() < 2 || request.locale.len() > 64 {
        anyhow::bail!("locale length is outside the supported range");
    }
    if request.message.trim().is_empty() || request.message.len() > max_message_bytes {
        anyhow::bail!("message is empty or exceeds the configured byte limit");
    }
    if request
        .revision_candidate
        .as_ref()
        .is_some_and(|candidate| candidate.len() > 262_144)
    {
        anyhow::bail!("revision_candidate exceeds the configured source limit");
    }
    if let Some(snapshot) = &request.editor_snapshot {
        if snapshot.files.is_empty() || snapshot.files.len() > 2 {
            anyhow::bail!("editor_snapshot must contain one or two files");
        }
        let mut paths = std::collections::HashSet::new();
        for file in &snapshot.files {
            if file.path != "indicators.ts" && file.path != "strategy.ts" {
                anyhow::bail!("editor_snapshot contains a path outside the edit allowlist");
            }
            if !paths.insert(file.path.as_str()) {
                anyhow::bail!("editor_snapshot contains a duplicate path");
            }
            if file.content.len() > 262_144
                || !validate_sha256(&file.sha256)
                || sha256_hex(file.content.as_bytes()) != file.sha256
                || file.monaco_version == 0
            {
                anyhow::bail!("editor_snapshot contains invalid file metadata");
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn editor_file(path: &str) -> EditorFile {
        let content = format!("source for {path}");
        EditorFile {
            path: path.to_owned(),
            sha256: sha256_hex(content.as_bytes()),
            content,
            monaco_version: 1,
            dirty: false,
        }
    }

    #[test]
    fn non_proposal_responses_continue_validation_repair_without_duplicate_feedback() {
        let mut errors = Vec::new();
        assert!(!queue_non_proposal_repair(&mut errors));

        errors.push("TypeScript: strategy.ts(1,1): missing required field".to_owned());
        assert!(queue_non_proposal_repair(&mut errors));
        let first_length = errors.len();
        assert!(queue_non_proposal_repair(&mut errors));
        assert_eq!(errors.len(), first_length);
        assert!(
            errors
                .iter()
                .any(|error| error == NON_PROPOSAL_REPAIR_FEEDBACK)
        );
    }

    #[test]
    fn generation_context_includes_indicator_inventory_without_market_or_portfolio_data() {
        let state = CurrentBacktestState {
            summary: "close 123.45; cash 10,000".to_owned(),
            configured_timeframes: Some(vec!["1m".to_owned(), "30m".to_owned()]),
            configured_indicators: Some(vec![crate::tools::backtest_status::ConfiguredIndicator {
                name: "EMA 20".to_owned(),
                timeframe: "30m".to_owned(),
            }]),
        };
        let context = generation_backtest_context(&state);

        assert!(context.contains("30m"));
        assert!(context.contains("EMA 20 (30m)"));
        assert!(!context.contains("123.45"));
        assert!(!context.contains("10,000"));
    }

    #[test]
    fn malformed_provider_text_is_retried_but_permanent_provider_errors_are_not() {
        let mut feedback = Vec::new();
        let reasoning_only = ProviderError {
            code: "provider_response_invalid",
            message: "Provider response did not contain a text message".to_owned(),
            retryable: false,
        };
        assert!(queue_provider_repair(&reasoning_only, &mut feedback));
        assert!(
            feedback
                .iter()
                .any(|item| item == PROVIDER_RESPONSE_REPAIR_FEEDBACK)
        );

        let permanent = ProviderError {
            code: "context_limit_exceeded",
            message: "The context is too large".to_owned(),
            retryable: false,
        };
        assert!(!queue_provider_repair(&permanent, &mut feedback));
    }

    #[test]
    fn validation_repair_timeout_is_localized_and_retryable() {
        let outcome = validation_repair_timeout("es");
        assert_eq!(
            outcome.error.as_ref().unwrap().code,
            "validation_repair_timeout"
        );
        assert!(
            outcome
                .error
                .as_ref()
                .unwrap()
                .message
                .contains("cinco minutos")
        );
        assert!(outcome.error.as_ref().unwrap().retryable);
    }

    #[test]
    fn validation_repairs_use_bounded_exponential_backoff() {
        assert_eq!(validation_repair_delay(1), Duration::from_secs(1));
        assert_eq!(validation_repair_delay(2), Duration::from_secs(2));
        assert_eq!(validation_repair_delay(3), Duration::from_secs(4));
        assert_eq!(validation_repair_delay(4), Duration::from_secs(4));

        assert_eq!(
            validation_repair_exhausted("es").error.unwrap().code,
            "validation_repair_limit"
        );
    }

    #[test]
    fn log_details_redact_secrets_escape_newlines_and_bound_output() {
        assert!(safe_log_detail("authorization: Bearer abcdefghijklmnop").contains("<redacted"));

        let escaped = safe_log_detail("first line\nsecond line");
        assert!(escaped.contains("\\n"));
        assert!(!escaped.contains('\n'));

        let oversized = "x".repeat(MAX_LOGGED_DIAGNOSTIC_BYTES + 1);
        let bounded = safe_log_detail(&oversized);
        assert!(bounded.ends_with("[truncated]"));
        assert!(bounded.len() < MAX_LOGGED_DIAGNOSTIC_BYTES + 32);
    }

    #[test]
    fn source_snapshot_selects_only_the_file_to_edit() {
        assert_eq!(
            source_kind_for_snapshot(&[editor_file("indicators.ts")]),
            Some(SourceKind::Indicator),
        );
        assert_eq!(
            source_kind_for_snapshot(&[editor_file("strategy.ts")]),
            Some(SourceKind::Strategy),
        );
        assert_eq!(
            source_kind_for_snapshot(&[editor_file("strategy.ts"), editor_file("indicators.ts"),]),
            Some(SourceKind::Strategy),
        );
        assert_eq!(
            source_kind_for_snapshot(&[
                editor_file("indicators.ts"),
                editor_file("strategy.ts"),
                editor_file("extra.ts"),
            ]),
            None,
        );
    }

    #[test]
    fn accumulation_prompt_offers_yes_no_and_preserves_agent_context() {
        let pending = PendingProposalAccumulation {
            request: "Añade un ADX".to_owned(),
            revision_candidate: "export function createIndicators() { return []; }".to_owned(),
            locale: "es".to_owned(),
            target_file: "indicators.ts".to_owned(),
        };
        let outcome = accumulation_question_outcome(&pending);
        let result = outcome.result.unwrap();

        assert_eq!(outcome.status, "completed");
        assert_eq!(result["ui_preset"], "yes_no");
        assert_eq!(result["target_file"], "indicators.ts");
        assert!(result["message"].as_str().unwrap().contains("conservar"));
        assert_eq!(
            result["pending_accumulation"]["revision_candidate"],
            pending.revision_candidate
        );
    }

    #[test]
    fn accumulation_reply_requires_a_clear_yes_or_no_and_only_uses_latest_assistant_prompt() {
        let pending = PendingProposalAccumulation {
            request: "Add ADX".to_owned(),
            revision_candidate: "previous source".to_owned(),
            locale: "en".to_owned(),
            target_file: "indicators.ts".to_owned(),
        };
        assert_eq!(classify_accumulation_reply("YES"), Some(true));
        assert_eq!(classify_accumulation_reply("sí."), Some(true));
        assert_eq!(classify_accumulation_reply("NO"), Some(false));
        assert_eq!(classify_accumulation_reply("maybe"), None);

        let assistant_prompt = ConversationMessage {
            id: "question".to_owned(),
            role: ConversationRole::Assistant,
            text: "Keep it?".to_owned(),
            pending_accumulation: Some(pending),
        };
        assert!(latest_pending_accumulation(std::slice::from_ref(&assistant_prompt)).is_some());

        let user_followup = ConversationMessage {
            id: "answer".to_owned(),
            role: ConversationRole::User,
            text: "YES".to_owned(),
            pending_accumulation: None,
        };
        assert!(
            latest_pending_accumulation(&[assistant_prompt, user_followup]).is_none(),
            "a stale prompt must not intercept later turns"
        );
    }

    #[test]
    fn operation_request_accepts_bounded_revision_candidate() {
        let request = OperationRequest {
            protocol_version: "1".to_owned(),
            session_id: Uuid::new_v4().to_string(),
            request_id: Uuid::new_v4().to_string(),
            locale: "es".to_owned(),
            message: "Repara el panel".to_owned(),
            editor_snapshot: Some(EditorSnapshot {
                workspace_revision: "a".repeat(64),
                files: vec![editor_file("indicators.ts")],
            }),
            revision_candidate: Some("export function createIndicators() { return []; }".into()),
            conversation_history: Vec::new(),
            accumulation_decision: None,
        };
        assert!(validate_request(&request, 16_384).is_ok());

        let oversized = OperationRequest {
            revision_candidate: Some("x".repeat(262_145)),
            ..request
        };
        assert!(validate_request(&oversized, 16_384).is_err());
    }
}
