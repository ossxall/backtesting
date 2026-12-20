use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, Query, Request, State, rejection::BytesRejection},
    http::{HeaderMap, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use backtesting_memory::{MAX_CONTENT_BYTES, MAX_TITLE_BYTES};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::sync::{Mutex as AsyncMutex, Semaphore, watch};
use uuid::Uuid;

use crate::{
    config::Config,
    store::{CreateOperation, OperationRow, Store},
    subagents::{self, CancellationRegistry, OperationTask},
    utils::{contains_secret_material, sha256_hex, unix_now, validate_sha256},
    workflow::{self, OperationRequest},
};

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<Config>,
    token: Arc<str>,
    store: Store,
    memory_agent: subagents::memory::MemoryAgent,
    bound_session: Arc<Mutex<Option<String>>>,
    cancellations: CancellationRegistry,
    enqueue_lock: Arc<AsyncMutex<()>>,
    heavy_operations: Arc<Semaphore>,
}

impl AppState {
    pub fn new(
        config: Config,
        token: String,
        store: Store,
        memory_agent: subagents::memory::MemoryAgent,
    ) -> Self {
        let permits = config.agent.max_concurrent_heavy_operations;
        Self {
            config: Arc::new(config),
            token: Arc::from(token),
            store,
            memory_agent,
            bound_session: Arc::new(Mutex::new(None)),
            cancellations: Arc::new(Mutex::new(HashMap::new())),
            enqueue_lock: Arc::new(AsyncMutex::new(())),
            heavy_operations: Arc::new(Semaphore::new(permits)),
        }
    }

    fn bind_session(&self, session_id: &str) -> Result<(), ApiError> {
        let mut bound = self
            .bound_session
            .lock()
            .map_err(|_| ApiError::internal("session state unavailable"))?;
        match bound.as_deref() {
            Some(existing) if existing != session_id => Err(ApiError::not_found()),
            Some(_) => self
                .store
                .touch_session(session_id)
                .map_err(|_| ApiError::internal("session state unavailable"))?
                .then_some(())
                .ok_or_else(ApiError::not_found),
            None => {
                if !self
                    .store
                    .touch_session(session_id)
                    .map_err(|_| ApiError::internal("session state unavailable"))?
                {
                    return Err(ApiError::not_found());
                }
                *bound = Some(session_id.to_owned());
                Ok(())
            }
        }
    }

    fn current_session(&self) -> Option<String> {
        self.bound_session.lock().ok()?.clone()
    }
}

pub fn router(state: Arc<AppState>) -> Router {
    let max_request_bytes = state.config.agent.max_request_body_bytes;
    Router::new()
        .route("/agent/v1/sessions", post(create_session))
        .route("/agent/v1/sessions/current", get(get_current_session))
        .route("/agent/v1/operations", post(create_operation))
        .route("/agent/v1/operations/{operation_id}", get(get_operation))
        .route(
            "/agent/v1/operations/{operation_id}/cancel",
            post(cancel_operation),
        )
        .route(
            "/agent/v1/operations/{operation_id}/approval",
            post(submit_approval),
        )
        .route("/agent/v1/memories", get(list_memories).post(create_memory))
        .route(
            "/agent/v1/memories/{memory_id}",
            put(update_memory).delete(delete_memory),
        )
        .route("/agent/v1/data", axum::routing::delete(delete_user_data))
        .layer(DefaultBodyLimit::max(max_request_bytes))
        .layer(middleware::from_fn_with_state(state.clone(), authenticate))
        .with_state(state)
}

async fn create_session(State(state): State<Arc<AppState>>) -> Response {
    let _enqueue_guard = state.enqueue_lock.lock().await;
    let session_id = Uuid::new_v4().to_string();
    if state.store.create_session(&session_id).is_err() {
        return ApiError::internal("Could not create agent session").into_response();
    }
    let Ok(mut bound) = state.bound_session.lock() else {
        return ApiError::internal("Session state unavailable").into_response();
    };
    *bound = Some(session_id.clone());
    (
        StatusCode::CREATED,
        Json(json!({
            "protocol_version": "1",
            "session_id": session_id,
        })),
    )
        .into_response()
}

async fn get_current_session(State(state): State<Arc<AppState>>) -> Response {
    let (session_id, mut messages) = match state.store.current_session_transcript() {
        Ok(Some(session)) => session,
        Ok(None) => {
            return Json(json!({
                "protocol_version": "1",
                "session_id": null,
                "messages": [],
            }))
            .into_response();
        }
        Err(_) => return ApiError::internal("Could not read current chat session").into_response(),
    };
    sanitize_session_messages(&mut messages);
    if let Err(error) = state.bind_session(&session_id) {
        return error.into_response();
    }
    Json(json!({
        "protocol_version": "1",
        "session_id": session_id,
        "messages": messages,
    }))
    .into_response()
}

fn sanitize_session_messages(messages: &mut [Value]) {
    let last_message_index = messages.len().checked_sub(1);
    for (index, message) in messages.iter_mut().enumerate() {
        let Some(object) = message.as_object_mut() else {
            continue;
        };
        object.remove("pending_accumulation");
        if Some(index) != last_message_index {
            object.remove("ui_preset");
        }
    }
}

async fn authenticate(
    State(state): State<Arc<AppState>>,
    request: Request,
    next: Next,
) -> Response {
    let headers = request.headers();
    let token_valid = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .is_some_and(|candidate| constant_time_eq(candidate.as_bytes(), state.token.as_bytes()));
    let origin_valid = headers.get(header::ORIGIN).is_none_or(|value| {
        value.to_str().ok() == Some(state.config.agent.allowed_ui_origin.as_str())
    });
    if !token_valid || !origin_valid {
        return ApiError::unauthorized().into_response();
    }
    next.run(request).await
}

async fn create_operation(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let body = match extract_body(body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    if !is_json(&headers) {
        return ApiError::bad_request("Content-Type must be application/json").into_response();
    }
    let mut request: OperationRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return ApiError::bad_request("Request body is invalid or contains unknown fields")
                .into_response();
        }
    };
    if let Err(error) =
        workflow::validate_request(&request, state.config.agent.max_user_message_bytes)
    {
        return ApiError::bad_request(&error.to_string()).into_response();
    }
    if let Err(error) = state.bind_session(&request.session_id) {
        return error.into_response();
    }

    let request_hash = match serde_json::to_vec(&request) {
        Ok(serialized) => sha256_hex(&serialized),
        Err(_) => {
            return ApiError::internal("Could not serialize operation request").into_response();
        }
    };
    let _enqueue_guard = state.enqueue_lock.lock().await;
    match state
        .store
        .find_request(&request.session_id, &request.request_id, &request_hash)
    {
        Ok(Some(existing)) => return accepted_http_response(&existing.operation_id),
        Err(error) => return ApiError::conflict(&error.to_string()).into_response(),
        Ok(None) => {}
    }
    match state.store.count_active_operations() {
        Ok(count) if count >= state.config.agent.max_queued_operations => {
            return ApiError::busy().into_response();
        }
        Err(_) => return ApiError::internal("Could not inspect operation queue").into_response(),
        _ => {}
    }

    let (current_session_id, transcript) = match state.store.current_session_transcript() {
        Ok(Some(session)) => session,
        Ok(None) => return ApiError::not_found().into_response(),
        Err(_) => return ApiError::internal("Could not read current chat session").into_response(),
    };
    if current_session_id != request.session_id {
        return ApiError::not_found().into_response();
    }
    request.conversation_history =
        match serde_json::from_value(serde_json::Value::Array(transcript)) {
            Ok(history) => history,
            Err(_) => {
                return ApiError::internal("Could not read current chat transcript")
                    .into_response();
            }
        };

    let operation_id = Uuid::new_v4().to_string();
    let provider_profile = state.config.active_profile.as_str();
    let (provider_id, model_id, provider_contract) = if provider_profile == "development" {
        let configured = state
            .config
            .profiles
            .development
            .configured_chat_providers();
        let provider_id = configured
            .iter()
            .map(|(provider, _)| *provider)
            .collect::<Vec<_>>()
            .join("->");
        let model_id = configured
            .iter()
            .map(|(_, model)| *model)
            .collect::<Vec<_>>()
            .join("->");
        let contract = match provider_id.as_str() {
            "opencode" => "opencode.chat-completions.v1",
            "openrouter" => "openrouter.chat-completions.v1",
            _ => "openai-compatible.chat-completions.v1",
        };
        (provider_id, model_id, contract)
    } else {
        (
            "company-api-mock".to_owned(),
            "company-api-mock/fixtures-v1".to_owned(),
            "company-provider.v1",
        )
    };
    let deadline = unix_now().saturating_add(state.config.agent.operation_timeout_seconds as i64);
    match state.store.create_operation(
        &operation_id,
        &request.session_id,
        &request.request_id,
        &request_hash,
        deadline,
        provider_profile,
        &provider_id,
        &model_id,
        provider_contract,
        &state.config.engine.contract_version,
        &request.message,
    ) {
        Ok(CreateOperation::Existing(existing)) => {
            return accepted_http_response(&existing.operation_id);
        }
        Ok(CreateOperation::New) => {}
        Err(error) => return ApiError::conflict(&error.to_string()).into_response(),
    }

    let (cancel_sender, cancel_receiver) = watch::channel(false);
    if let Ok(mut cancellations) = state.cancellations.lock() {
        cancellations.insert(operation_id.clone(), cancel_sender);
    }
    subagents::spawn_operation(OperationTask {
        config: state.config.clone(),
        store: state.store.clone(),
        memory_agent: state.memory_agent.clone(),
        heavy_operations: state.heavy_operations.clone(),
        cancellations: state.cancellations.clone(),
        operation_id: operation_id.clone(),
        request,
        deadline,
        cancel_receiver,
    });

    accepted_http_response(&operation_id)
}

async fn get_operation(
    State(state): State<Arc<AppState>>,
    Path(operation_id): Path<String>,
) -> Response {
    if Uuid::parse_str(&operation_id).is_err() {
        return ApiError::not_found().into_response();
    }
    let Some(session_id) = state.current_session() else {
        return ApiError::not_found().into_response();
    };
    let mut operation = match state.store.get_operation(&session_id, &operation_id) {
        Ok(Some(operation)) => operation,
        Ok(None) => return ApiError::not_found().into_response(),
        Err(_) => return ApiError::internal("Could not read operation").into_response(),
    };
    if matches!(operation.status.as_str(), "awaiting_user" | "completed")
        && (operation.result.is_none() || operation.deadline_at <= unix_now())
    {
        let _ = state.store.expire_operation(&session_id, &operation_id);
        operation = match state.store.get_operation(&session_id, &operation_id) {
            Ok(Some(operation)) => operation,
            _ => return ApiError::internal("Could not expire operation").into_response(),
        };
    }
    Json(operation_status(&operation)).into_response()
}

async fn cancel_operation(
    State(state): State<Arc<AppState>>,
    Path(operation_id): Path<String>,
) -> Response {
    if Uuid::parse_str(&operation_id).is_err() {
        return ApiError::not_found().into_response();
    }
    let Some(session_id) = state.current_session() else {
        return ApiError::not_found().into_response();
    };
    let (operation, was_cancelled) = match state.store.cancel(&session_id, &operation_id) {
        Ok(Some(operation)) => operation,
        Ok(None) => return ApiError::not_found().into_response(),
        Err(_) => return ApiError::internal("Could not cancel operation").into_response(),
    };
    if !was_cancelled {
        return ApiError::conflict("Operation has already terminated").into_response();
    }
    if let Ok(cancellations) = state.cancellations.lock()
        && let Some(sender) = cancellations.get(&operation_id)
    {
        let _ = sender.send(true);
    }
    Json(operation_status(&operation)).into_response()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ApprovalRequest {
    protocol_version: String,
    decision: String,
    action: String,
    proposal_id: String,
    proposal_sha256: String,
    base_revision: String,
}

async fn submit_approval(
    State(state): State<Arc<AppState>>,
    Path(operation_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let body = match extract_body(body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    if Uuid::parse_str(&operation_id).is_err() || !is_json(&headers) {
        return ApiError::bad_request("Invalid operation id or content type").into_response();
    }
    let request: ApprovalRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return ApiError::bad_request("Approval body is invalid or contains unknown fields")
                .into_response();
        }
    };
    if request.protocol_version != "1"
        || !matches!(request.decision.as_str(), "approve" | "reject")
        || !matches!(
            request.action.as_str(),
            "editor.apply" | "backtest.activate"
        )
        || Uuid::parse_str(&request.proposal_id).is_err()
        || !validate_sha256(&request.proposal_sha256)
        || !validate_sha256(&request.base_revision)
    {
        return ApiError::bad_request("Approval fields do not match protocol version 1")
            .into_response();
    }
    let Some(session_id) = state.current_session() else {
        return ApiError::not_found().into_response();
    };
    let decision = request.decision.clone();
    let recorded = state.store.record_approval(
        &session_id,
        &operation_id,
        &request.decision,
        &request.action,
        &request.proposal_id,
        &request.proposal_sha256,
        &request.base_revision,
        state.config.agent.approval_ttl_seconds,
    );
    match recorded {
        Ok(false) => ApiError::not_found().into_response(),
        Ok(true) => Json(json!({
            "protocol_version": "1",
            "operation_id": operation_id,
            "decision": decision,
            "approval_status": if decision == "approve" { "recorded" } else { "rejected" },
        }))
        .into_response(),
        Err(error) => ApiError::conflict(&error.to_string()).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeleteDataRequest {
    protocol_version: String,
    session_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MemorySessionQuery {
    session_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MemoryWriteRequest {
    protocol_version: String,
    session_id: Option<String>,
    title: String,
    content: String,
}

async fn list_memories(
    State(state): State<Arc<AppState>>,
    Query(query): Query<MemorySessionQuery>,
) -> Response {
    let _legacy_session_id = query.session_id;
    match state.memory_agent.list() {
        Ok(memories) => Json(json!({
            "protocol_version": "1",
            "memories": memories,
        }))
        .into_response(),
        Err(_) => ApiError::internal("Could not read agent memories").into_response(),
    }
}

async fn create_memory(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let body = match extract_body(body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    if !is_json(&headers) {
        return ApiError::bad_request("Content-Type must be application/json").into_response();
    }
    let request: MemoryWriteRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return ApiError::bad_request("Memory body is invalid or contains unknown fields")
                .into_response();
        }
    };
    if let Some(error) = validate_memory_request(&request) {
        return error.into_response();
    }
    match state
        .memory_agent
        .create(&request.title, &request.content)
        .await
    {
        Ok(memory) => (
            StatusCode::CREATED,
            Json(json!({"protocol_version": "1", "memory": memory})),
        )
            .into_response(),
        Err(error) if error.to_string().contains("limit reached") => {
            ApiError::conflict("The global memory limit has been reached").into_response()
        }
        Err(error) if error.to_string().contains("size limit") => {
            ApiError::conflict("The memory database has reached its size limit").into_response()
        }
        Err(_) => ApiError::internal("Could not save agent memory").into_response(),
    }
}

async fn update_memory(
    State(state): State<Arc<AppState>>,
    Path(memory_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    if Uuid::parse_str(&memory_id).is_err() {
        return ApiError::not_found().into_response();
    }
    let body = match extract_body(body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    if !is_json(&headers) {
        return ApiError::bad_request("Content-Type must be application/json").into_response();
    }
    let request: MemoryWriteRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return ApiError::bad_request("Memory body is invalid or contains unknown fields")
                .into_response();
        }
    };
    if let Some(error) = validate_memory_request(&request) {
        return error.into_response();
    }
    match state
        .memory_agent
        .update(&memory_id, &request.title, &request.content)
        .await
    {
        Ok(Some(memory)) => {
            Json(json!({"protocol_version": "1", "memory": memory})).into_response()
        }
        Ok(None) => ApiError::not_found().into_response(),
        Err(error) if error.to_string().contains("size limit") => {
            ApiError::conflict("The memory database has reached its size limit").into_response()
        }
        Err(_) => ApiError::internal("Could not update agent memory").into_response(),
    }
}

async fn delete_memory(
    State(state): State<Arc<AppState>>,
    Path(memory_id): Path<String>,
    Query(query): Query<MemorySessionQuery>,
) -> Response {
    if Uuid::parse_str(&memory_id).is_err() {
        return ApiError::not_found().into_response();
    }
    let _legacy_session_id = query.session_id;
    match state.memory_agent.delete(&memory_id).await {
        Ok(true) => Json(json!({"protocol_version": "1", "deleted": true})).into_response(),
        Ok(false) => ApiError::not_found().into_response(),
        Err(_) => ApiError::internal("Could not delete agent memory").into_response(),
    }
}

fn validate_memory_request(request: &MemoryWriteRequest) -> Option<ApiError> {
    if request.protocol_version != "1"
        || request
            .session_id
            .as_deref()
            .is_some_and(|session_id| Uuid::parse_str(session_id).is_err())
    {
        return Some(ApiError::bad_request(
            "Memory fields do not match protocol version 1",
        ));
    }
    if request.title.trim().is_empty()
        || request.title.len() > MAX_TITLE_BYTES
        || request.content.trim().is_empty()
        || request.content.len() > MAX_CONTENT_BYTES
    {
        return Some(ApiError::bad_request(
            "Memory title or content is empty or exceeds its byte limit",
        ));
    }
    if contains_secret_material(&format!("{}\n{}", request.title, request.content)) {
        return Some(ApiError::bad_request(
            "Likely credential material cannot be saved as memory",
        ));
    }
    None
}

async fn delete_user_data(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let body = match extract_body(body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    if !state.config.storage.allow_user_deletion {
        return ApiError::conflict("User data deletion is disabled by deployment configuration")
            .into_response();
    }
    if !is_json(&headers) {
        return ApiError::bad_request("Content-Type must be application/json").into_response();
    }
    let request: DeleteDataRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return ApiError::bad_request("Delete request is invalid or contains unknown fields")
                .into_response();
        }
    };
    if request.protocol_version != "1" || Uuid::parse_str(&request.session_id).is_err() {
        return ApiError::bad_request("Delete request fields do not match protocol version 1")
            .into_response();
    }
    if let Err(error) = state.bind_session(&request.session_id) {
        return error.into_response();
    }
    let _enqueue_guard = state.enqueue_lock.lock().await;
    match state.store.count_active_operations() {
        Ok(0) => {}
        Ok(_) => {
            return ApiError::conflict("Active operations must finish before deleting agent data")
                .into_response();
        }
        Err(_) => {
            return ApiError::internal("Could not inspect active agent operations").into_response();
        }
    }
    match state.store.delete_user_data() {
        Ok(()) => {
            if state.memory_agent.clear_all().await.is_err() {
                return ApiError::internal(
                    "Agent records were deleted but memory cleanup failed; retry deletion",
                )
                .into_response();
            }
            if let Ok(mut bound) = state.bound_session.lock() {
                *bound = None;
            }
            Json(json!({"protocol_version": "1", "deleted": true})).into_response()
        }
        Err(error) => ApiError::conflict(&error.to_string()).into_response(),
    }
}

#[derive(Serialize)]
struct OperationAccepted {
    protocol_version: &'static str,
    operation_id: String,
    status: &'static str,
}

fn accepted_response(operation_id: &str) -> OperationAccepted {
    OperationAccepted {
        protocol_version: "1",
        operation_id: operation_id.to_owned(),
        status: "queued",
    }
}

fn accepted_http_response(operation_id: &str) -> Response {
    (StatusCode::ACCEPTED, Json(accepted_response(operation_id))).into_response()
}

#[derive(Serialize)]
struct OperationStatus {
    protocol_version: &'static str,
    operation_id: String,
    status: String,
    stage: String,
    progress: u8,
    deadline: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<StatusError>,
}

#[derive(Serialize)]
struct StatusError {
    code: String,
    message: String,
    retryable: bool,
}

fn operation_status(operation: &OperationRow) -> OperationStatus {
    let deadline = DateTime::<Utc>::from_timestamp(operation.deadline_at, 0)
        .unwrap_or_else(Utc::now)
        .to_rfc3339();
    OperationStatus {
        protocol_version: "1",
        operation_id: operation.operation_id.clone(),
        status: operation.status.clone(),
        stage: operation.stage.clone(),
        progress: operation.progress,
        deadline,
        result: operation.result.clone(),
        error: operation.error.as_ref().map(|error| StatusError {
            code: error.code.clone(),
            message: error.message.clone(),
            retryable: error.retryable,
        }),
    }
}

#[derive(Serialize)]
struct ErrorResponse {
    protocol_version: &'static str,
    error: StatusError,
}

struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: String,
    retryable: bool,
}

impl ApiError {
    fn unauthorized() -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            code: "unauthorized",
            message: "Missing or invalid agent session token".to_owned(),
            retryable: false,
        }
    }
    fn not_found() -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "not_found",
            message: "Resource is not visible to this session".to_owned(),
            retryable: false,
        }
    }
    fn bad_request(message: &str) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "bad_request",
            message: message.to_owned(),
            retryable: false,
        }
    }
    fn conflict(message: &str) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "conflict",
            message: message.to_owned(),
            retryable: false,
        }
    }
    fn busy() -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            code: "queue_full",
            message: "Agent operation queue is full".to_owned(),
            retryable: true,
        }
    }
    fn too_large() -> Self {
        Self {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            code: "request_too_large",
            message: "Request body exceeds the configured byte limit".to_owned(),
            retryable: false,
        }
    }
    fn internal(message: &str) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "internal_error",
            message: message.to_owned(),
            retryable: false,
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = ErrorResponse {
            protocol_version: "1",
            error: StatusError {
                code: self.code.to_owned(),
                message: self.message,
                retryable: self.retryable,
            },
        };
        (self.status, Json(body)).into_response()
    }
}

fn is_json(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value == "application/json" || value.starts_with("application/json;"))
}

fn extract_body(body: Result<Bytes, BytesRejection>) -> Result<Bytes, Response> {
    body.map_err(|rejection| {
        if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE {
            ApiError::too_large().into_response()
        } else {
            ApiError::bad_request("Request body could not be read").into_response()
        }
    })
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    let max_length = left.len().max(right.len());
    let mut difference = left.len() ^ right.len();
    for index in 0..max_length {
        let lhs = left.get(index).copied().unwrap_or(0);
        let rhs = right.get(index).copied().unwrap_or(0);
        difference |= (lhs ^ rhs) as usize;
    }
    difference == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;

    fn test_state() -> Arc<AppState> {
        let config_path =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("config.example.toml");
        let config = Config::load(&config_path).unwrap();
        let embedding_client =
            crate::embeddings::EmbeddingClient::new(&config.memory, None).unwrap();
        let db_path = std::env::temp_dir().join(format!("agent-api-{}.db", Uuid::new_v4()));
        let memory_db_path =
            std::env::temp_dir().join(format!("agent-api-memory-{}.db", Uuid::new_v4()));
        let memory_agent = subagents::memory::MemoryAgent::new(
            backtesting_memory::MemoryStore::open(&memory_db_path).unwrap(),
            embedding_client,
        );
        Arc::new(AppState::new(
            config,
            "t".repeat(48),
            Store::open(&db_path, 4_194_304, 64 * 1024 * 1024).unwrap(),
            memory_agent,
        ))
    }

    #[test]
    fn current_session_hides_private_context_and_only_keeps_the_latest_button_preset() {
        let mut messages = vec![
            json!({
                "id": "old-question",
                "role": "assistant",
                "ui_preset": "yes_no",
                "pending_accumulation": {"revision_candidate": "private source"},
            }),
            json!({
                "id": "latest-question",
                "role": "assistant",
                "ui_preset": "yes_no",
                "pending_accumulation": {"revision_candidate": "private source"},
            }),
        ];

        sanitize_session_messages(&mut messages);

        assert!(messages[0].get("ui_preset").is_none());
        assert!(
            messages
                .iter()
                .all(|message| { message.get("pending_accumulation").is_none() })
        );
        assert_eq!(messages[1]["ui_preset"], "yes_no");
    }

    #[tokio::test]
    async fn requires_bearer_token_and_rejects_bad_origin() {
        let app = router(test_state());
        let missing = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/agent/v1/operations")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(missing.status(), StatusCode::UNAUTHORIZED);
        let wrong_origin = app
            .oneshot(
                Request::builder()
                    .uri("/agent/v1/operations")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .header("Origin", "https://untrusted.invalid")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(wrong_origin.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn operation_request_is_idempotent_and_bound_to_one_session() {
        let app = router(test_state());
        let session_id = create_test_session(&app).await;
        let request_id = Uuid::new_v4().to_string();
        let body = json!({
            "protocol_version": "1",
            "session_id": session_id,
            "request_id": request_id,
            "locale": "en",
            "message": "Explain what an indicator is."
        });
        let accepted = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/agent/v1/operations")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .header("Origin", "http://localhost:5173")
                    .header("Content-Type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(accepted.status(), StatusCode::ACCEPTED);
        let accepted: Value = serde_json::from_slice(
            &axum::body::to_bytes(accepted.into_body(), 4096)
                .await
                .unwrap(),
        )
        .unwrap();
        let operation_id = accepted["operation_id"].as_str().unwrap();

        let current_chat = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/agent/v1/sessions/current")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let current_chat: Value = serde_json::from_slice(
            &axum::body::to_bytes(current_chat.into_body(), 16_384)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            current_chat["messages"][0]["text"],
            "Explain what an indicator is."
        );
        assert_eq!(current_chat["messages"][0]["role"], "user");

        let duplicate = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/agent/v1/operations")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .header("Content-Type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(duplicate.status(), StatusCode::ACCEPTED);
        let duplicate: Value = serde_json::from_slice(
            &axum::body::to_bytes(duplicate.into_body(), 4096)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(duplicate["operation_id"], operation_id);

        let other_session = json!({
            "protocol_version": "1",
            "session_id": Uuid::new_v4(),
            "request_id": Uuid::new_v4(),
            "locale": "en",
            "message": "pause"
        });
        let invisible = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/agent/v1/operations")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .header("Content-Type", "application/json")
                    .body(Body::from(other_session.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(invisible.status(), StatusCode::NOT_FOUND);

        let new_session_id = create_test_session(&app).await;
        assert_ne!(new_session_id, session_id);
        let old_operation = app
            .oneshot(
                Request::builder()
                    .uri(format!("/agent/v1/operations/{operation_id}"))
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(old_operation.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn new_session_rotates_the_current_session_without_transcript_payloads() {
        let app = router(test_state());
        let previous_session_id = create_test_session(&app).await;
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/agent/v1/sessions")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let body: Value = serde_json::from_slice(
            &axum::body::to_bytes(response.into_body(), 4096)
                .await
                .unwrap(),
        )
        .unwrap();
        let new_session_id = body["session_id"].as_str().unwrap();
        assert_ne!(new_session_id, previous_session_id);

        let current = app
            .oneshot(
                Request::builder()
                    .uri("/agent/v1/sessions/current")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(current.status(), StatusCode::OK);
        let current: Value = serde_json::from_slice(
            &axum::body::to_bytes(current.into_body(), 4096)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(current["session_id"], new_session_id);
        assert_eq!(current["messages"], json!([]));
    }

    #[tokio::test]
    async fn memories_are_global_and_reject_secret_material() {
        let app = router(test_state());
        let session_id = create_test_session(&app).await;
        let saved = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/agent/v1/memories")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .header("Content-Type", "application/json")
                    .body(Body::from(
                        json!({
                            "protocol_version": "1",
                            "title": "Indicator preference",
                            "content": "Prefer Wilder smoothing for RSI."
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(saved.status(), StatusCode::CREATED);
        let saved: Value =
            serde_json::from_slice(&axum::body::to_bytes(saved.into_body(), 4096).await.unwrap())
                .unwrap();
        let memory_id = saved["memory"]["id"].as_str().unwrap().to_owned();

        let listed = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/agent/v1/memories?session_id={session_id}"))
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(listed.status(), StatusCode::OK);
        let listed: Value = serde_json::from_slice(
            &axum::body::to_bytes(listed.into_body(), 4096)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(listed["memories"].as_array().unwrap().len(), 1);
        assert_eq!(listed["memories"][0]["id"], memory_id);

        let other_session = Uuid::new_v4();
        let isolated = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/agent/v1/memories?session_id={other_session}"))
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(isolated.status(), StatusCode::OK);
        let isolated: Value = serde_json::from_slice(
            &axum::body::to_bytes(isolated.into_body(), 4096)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(isolated["memories"].as_array().unwrap().len(), 1);

        let updated = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri(format!("/agent/v1/memories/{memory_id}"))
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .header("Content-Type", "application/json")
                    .body(Body::from(
                        json!({
                            "protocol_version": "1",
                            "session_id": session_id,
                            "title": "Updated preference",
                            "content": "Prefer a 14 period RSI."
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(updated.status(), StatusCode::OK);

        let secret = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/agent/v1/memories")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .header("Content-Type", "application/json")
                    .body(Body::from(
                        json!({
                            "protocol_version": "1",
                            "session_id": session_id,
                            "title": "Credential",
                            "content": "api_key = abcdefghijklmnop"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(secret.status(), StatusCode::BAD_REQUEST);

        let deleted = app
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!(
                        "/agent/v1/memories/{memory_id}?session_id={session_id}"
                    ))
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(deleted.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn delete_agent_data_also_clears_the_separate_memory_database() {
        let state = test_state();
        let app = router(state.clone());
        let session_id = create_test_session(&app).await;
        state
            .memory_agent
            .create("Preference", "Use a 14 period RSI.")
            .await
            .unwrap();
        let response = app
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri("/agent/v1/data")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .header("Content-Type", "application/json")
                    .body(Body::from(
                        json!({
                            "protocol_version": "1",
                            "session_id": session_id
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert!(state.memory_agent.list().unwrap().is_empty());
    }

    #[tokio::test]
    async fn oversized_request_uses_the_versioned_json_error_contract() {
        let app = router(test_state());
        let oversized = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/agent/v1/operations")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .header("Content-Type", "application/json")
                    .body(Body::from(vec![b'x'; 3_211_265]))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(oversized.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let body: Value = serde_json::from_slice(
            &axum::body::to_bytes(oversized.into_body(), 4096)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(body["protocol_version"], "1");
        assert_eq!(body["error"]["code"], "request_too_large");
    }

    #[test]
    fn bearer_comparison_handles_different_lengths() {
        assert!(!constant_time_eq(b"token", b"tokenx"));
        assert!(constant_time_eq(b"token", b"token"));
    }

    async fn create_test_session(app: &Router) -> String {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/agent/v1/sessions")
                    .header("Authorization", format!("Bearer {}", "t".repeat(48)))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let body: Value = serde_json::from_slice(
            &axum::body::to_bytes(response.into_body(), 4096)
                .await
                .unwrap(),
        )
        .unwrap();
        body["session_id"].as_str().unwrap().to_owned()
    }
}
