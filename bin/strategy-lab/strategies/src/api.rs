use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path as AxumPath, Request, State, rejection::JsonRejection},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sqlx::{PgPool, types::Json as SqlJson};
use std::collections::HashSet;
use uuid::Uuid;

const MAX_REQUEST_BYTES: usize = 1_000_000;
const MAX_STRATEGY_NAME_CHARACTERS: usize = 120;
const MAX_NODES: usize = 128;
const MAX_EDGES: usize = 512;
const MAX_ID_CHARACTERS: usize = 128;

pub fn router(pool: PgPool) -> Router {
    Router::new()
        .route("/api/strategy-lab/strategies/health", get(health))
        .route(
            "/api/strategy-lab/strategies",
            get(list_strategies).post(create_strategy),
        )
        .route(
            "/api/strategy-lab/strategies/{id}",
            get(get_strategy)
                .put(update_strategy)
                .delete(delete_strategy),
        )
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
        .layer(middleware::from_fn(no_store))
        .with_state(pool)
}

async fn no_store(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    response
}

async fn health(State(pool): State<PgPool>) -> Result<StatusCode, ApiError> {
    sqlx::query("SELECT 1")
        .execute(&pool)
        .await
        .map_err(database_error)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct StrategySummary {
    id: Uuid,
    name: String,
    revision: i32,
    created_at: String,
    updated_at: String,
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct Strategy {
    id: Uuid,
    name: String,
    document: SqlJson<Value>,
    revision: i32,
    created_at: String,
    updated_at: String,
}

async fn list_strategies(
    State(pool): State<PgPool>,
) -> Result<Json<Vec<StrategySummary>>, ApiError> {
    let strategies = sqlx::query_as::<_, StrategySummary>(
        "SELECT id, name, revision, created_at::text AS created_at, updated_at::text AS updated_at \
         FROM strategy_lab.strategies ORDER BY updated_at DESC, id",
    )
    .fetch_all(&pool)
    .await
    .map_err(database_error)?;
    Ok(Json(strategies))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateStrategy {
    name: String,
    document: Value,
}

async fn create_strategy(
    State(pool): State<PgPool>,
    request: Result<Json<CreateStrategy>, JsonRejection>,
) -> Result<(StatusCode, Json<Strategy>), ApiError> {
    let Json(request) = parse_json(request)?;
    let name = validate_strategy_name(request.name)?;
    let document = validate_document(request.document)?;
    let strategy = sqlx::query_as::<_, Strategy>(
        "INSERT INTO strategy_lab.strategies (id, name, document) VALUES ($1, $2, $3) \
         RETURNING id, name, document, revision, created_at::text AS created_at, updated_at::text AS updated_at",
    )
    .bind(Uuid::new_v4())
    .bind(name)
    .bind(SqlJson(document))
    .fetch_one(&pool)
    .await
    .map_err(database_error)?;
    Ok((StatusCode::CREATED, Json(strategy)))
}

async fn get_strategy(
    State(pool): State<PgPool>,
    AxumPath(raw_id): AxumPath<String>,
) -> Result<Json<Strategy>, ApiError> {
    let id = parse_id(&raw_id)?;
    let strategy = sqlx::query_as::<_, Strategy>(
        "SELECT id, name, document, revision, created_at::text AS created_at, updated_at::text AS updated_at \
         FROM strategy_lab.strategies WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(&pool)
    .await
    .map_err(database_error)?
    .ok_or_else(ApiError::not_found)?;
    Ok(Json(strategy))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateStrategy {
    expected_revision: i32,
    name: Option<String>,
    document: Option<Value>,
}

async fn update_strategy(
    State(pool): State<PgPool>,
    AxumPath(raw_id): AxumPath<String>,
    request: Result<Json<UpdateStrategy>, JsonRejection>,
) -> Result<Json<Strategy>, ApiError> {
    let id = parse_id(&raw_id)?;
    let Json(request) = parse_json(request)?;
    if request.expected_revision < 1 {
        return Err(ApiError::bad_request(
            "expectedRevision must be a positive revision number.",
        ));
    }
    if request.name.is_none() && request.document.is_none() {
        return Err(ApiError::bad_request(
            "Provide a new strategy name, document, or both.",
        ));
    }
    let name = request.name.map(validate_strategy_name).transpose()?;
    let document = request.document.map(validate_document).transpose()?;

    let strategy = sqlx::query_as::<_, Strategy>(
        "UPDATE strategy_lab.strategies \
         SET name = COALESCE($3, name), document = COALESCE($4, document), \
             revision = revision + 1, updated_at = clock_timestamp() \
         WHERE id = $1 AND revision = $2 \
         RETURNING id, name, document, revision, created_at::text AS created_at, updated_at::text AS updated_at",
    )
    .bind(id)
    .bind(request.expected_revision)
    .bind(name)
    .bind(document.map(SqlJson))
    .fetch_optional(&pool)
    .await
    .map_err(database_error)?;

    match strategy {
        Some(strategy) => Ok(Json(strategy)),
        None => ensure_exists_or_conflict(&pool, id).await?,
    }
}

async fn delete_strategy(
    State(pool): State<PgPool>,
    AxumPath(raw_id): AxumPath<String>,
) -> Result<StatusCode, ApiError> {
    let id = parse_id(&raw_id)?;
    let result = sqlx::query("DELETE FROM strategy_lab.strategies WHERE id = $1")
        .bind(id)
        .execute(&pool)
        .await
        .map_err(database_error)?;
    if result.rows_affected() == 0 {
        return Err(ApiError::not_found());
    }
    Ok(StatusCode::NO_CONTENT)
}

fn validate_strategy_name(name: String) -> Result<String, ApiError> {
    let name = name.trim().to_owned();
    let length = name.chars().count();
    if length == 0 || length > MAX_STRATEGY_NAME_CHARACTERS {
        return Err(ApiError::bad_request(
            "Strategy names must contain between 1 and 120 characters.",
        ));
    }
    Ok(name)
}

fn validate_document(document: Value) -> Result<Value, ApiError> {
    let parsed: StrategyDocument = serde_json::from_value(document)
        .map_err(|_| ApiError::bad_request("The strategy document has an invalid structure."))?;
    if parsed.version != 1 {
        return Err(ApiError::bad_request(
            "Only strategy document version 1 is supported.",
        ));
    }
    if parsed.nodes.is_empty() || parsed.nodes.len() > MAX_NODES {
        return Err(ApiError::bad_request(
            "A strategy must contain between 1 and 128 nodes.",
        ));
    }
    if parsed.edges.len() > MAX_EDGES {
        return Err(ApiError::bad_request(
            "A strategy cannot contain more than 512 connections.",
        ));
    }
    if !parsed.initial_capital.is_finite() || parsed.initial_capital < 0.0 {
        return Err(ApiError::bad_request(
            "initialCapital must be a finite, non-negative number.",
        ));
    }

    let mut node_ids = HashSet::with_capacity(parsed.nodes.len());
    for node in &parsed.nodes {
        if !valid_identifier(&node.id) || !node_ids.insert(node.id.as_str()) {
            return Err(ApiError::bad_request(
                "Strategy node IDs must be valid and unique.",
            ));
        }
        if node.node_type != "strategy" {
            return Err(ApiError::bad_request(
                "Strategy nodes must use the strategy node type.",
            ));
        }
        if !valid_strategy_node_data(&node.data) {
            return Err(ApiError::bad_request(
                "A strategy node contains invalid or unsupported data.",
            ));
        }
    }

    let mut edge_ids = HashSet::with_capacity(parsed.edges.len());
    for edge in &parsed.edges {
        if !valid_identifier(&edge.id) || !edge_ids.insert(edge.id.as_str()) {
            return Err(ApiError::bad_request(
                "Strategy connection IDs must be valid and unique.",
            ));
        }
        if !node_ids.contains(edge.source.as_str()) || !node_ids.contains(edge.target.as_str()) {
            return Err(ApiError::bad_request(
                "Every strategy connection must reference existing nodes.",
            ));
        }
    }

    serde_json::to_value(parsed)
        .map_err(|_| ApiError::bad_request("The strategy document could not be normalized."))
}

fn valid_strategy_node_data(data: &Map<String, Value>) -> bool {
    const ALLOWED_FIELDS: [&str; 12] = [
        "blockId",
        "eyebrow",
        "title",
        "subtitle",
        "icon",
        "tag",
        "value",
        "acceptsInput",
        "datasetId",
        "code",
        "indicators",
        "timeframes",
    ];

    if data
        .keys()
        .any(|key| !ALLOWED_FIELDS.contains(&key.as_str()))
    {
        return false;
    }

    for (field, max_length) in [
        ("blockId", 80),
        ("eyebrow", 80),
        ("title", 120),
        ("subtitle", 240),
        ("icon", 80),
        ("tag", 80),
        ("value", 80),
    ] {
        if data
            .get(field)
            .and_then(Value::as_str)
            .is_none_or(|value| value.is_empty() || value.chars().count() > max_length)
        {
            return false;
        }
    }
    const ICONS: [&str; 23] = [
        "activity",
        "chart",
        "check",
        "circleHelp",
        "clock",
        "code",
        "database",
        "history",
        "info",
        "keyboard",
        "list",
        "maximize",
        "more",
        "move",
        "play",
        "plus",
        "redo",
        "settings",
        "undo",
        "workflow",
        "x",
        "zoomIn",
        "zoomOut",
    ];
    if !data
        .get("icon")
        .and_then(Value::as_str)
        .is_some_and(|icon| ICONS.contains(&icon))
    {
        return false;
    }

    if !data
        .get("acceptsInput")
        .is_some_and(|value| value.is_boolean())
    {
        return false;
    }
    if data
        .get("datasetId")
        .is_some_and(|value| !value.is_string())
        || data.get("code").is_some_and(|value| !value.is_string())
    {
        return false;
    }
    if data.get("timeframes").is_some_and(|value| {
        value.as_array().is_none_or(|timeframes| {
            timeframes.len() > 14
                || timeframes.iter().any(|timeframe| {
                    timeframe
                        .as_str()
                        .is_none_or(|timeframe| timeframe.is_empty() || timeframe.len() > 8)
                })
        })
    }) {
        return false;
    }
    if data.get("indicators").is_some_and(|value| {
        value.as_array().is_none_or(|indicators| {
            indicators.len() > 128
                || indicators.iter().any(|indicator| {
                    let Some(indicator) = indicator.as_object() else {
                        return true;
                    };
                    ["id", "indicatorId", "title", "subtitle", "tag", "timeframe"]
                        .iter()
                        .any(|field| {
                            indicator
                                .get(*field)
                                .and_then(Value::as_str)
                                .is_none_or(str::is_empty)
                        })
                })
        })
    }) {
        return false;
    }
    true
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StrategyDocument {
    version: u8,
    nodes: Vec<StrategyNode>,
    edges: Vec<StrategyEdge>,
    #[serde(rename = "initialCapital")]
    initial_capital: f64,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct StrategyNode {
    id: String,
    #[serde(rename = "type")]
    node_type: String,
    data: Map<String, Value>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct StrategyEdge {
    id: String,
    source: String,
    target: String,
}

fn valid_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.chars().count() <= MAX_ID_CHARACTERS
        && !value.chars().any(char::is_control)
}

fn parse_id(raw_id: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(raw_id).map_err(|_| ApiError::bad_request("Strategy IDs must be valid UUIDs."))
}

async fn ensure_exists_or_conflict<T>(pool: &PgPool, id: Uuid) -> Result<T, ApiError> {
    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM strategy_lab.strategies WHERE id = $1)")
            .bind(id)
            .fetch_one(pool)
            .await
            .map_err(database_error)?;
    if exists {
        Err(ApiError::conflict(
            "This strategy was changed elsewhere. Reload it before saving.",
        ))
    } else {
        Err(ApiError::not_found())
    }
}

fn parse_json<T>(request: Result<Json<T>, JsonRejection>) -> Result<Json<T>, ApiError> {
    request.map_err(|rejection| {
        if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE {
            ApiError::payload_too_large("Request body exceeds the 1 MB limit.")
        } else {
            ApiError::bad_request(format!("Invalid JSON request: {}", rejection.body_text()))
        }
    })
}

fn database_error(error: sqlx::Error) -> ApiError {
    if let sqlx::Error::Database(database_error) = &error
        && database_error.code().as_deref() == Some("23505")
    {
        return ApiError::conflict("A strategy with that name already exists.");
    }

    let unavailable = matches!(
        &error,
        sqlx::Error::Io(_) | sqlx::Error::PoolTimedOut | sqlx::Error::PoolClosed
    ) || matches!(
        &error,
        sqlx::Error::Database(database_error)
            if database_error.code().is_some_and(|code| {
                code.starts_with("08") || code.as_ref() == "57P03"
            })
    );
    eprintln!("[strategy-lab-strategies] database request failed: {error}");
    if unavailable {
        ApiError::unavailable()
    } else {
        ApiError::internal()
    }
}

#[derive(Serialize)]
struct ErrorResponse {
    code: &'static str,
    message: String,
}

#[derive(Debug)]
struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: String,
}

impl ApiError {
    fn bad_request(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "validation_error",
            message: message.into(),
        }
    }

    fn payload_too_large(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            code: "payload_too_large",
            message: message.into(),
        }
    }

    fn not_found() -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "strategy_not_found",
            message: "Strategy not found.".to_owned(),
        }
    }

    fn conflict(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "conflict",
            message: message.into(),
        }
    }

    fn internal() -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "internal_error",
            message: "The strategy service could not complete the request.".to_owned(),
        }
    }

    fn unavailable() -> Self {
        Self {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: "database_unavailable",
            message: "The database is temporarily unavailable. Your changes have not been saved."
                .to_owned(),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(ErrorResponse {
                code: self.code,
                message: self.message,
            }),
        )
            .into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use sqlx::postgres::PgPoolOptions;
    use tower::ServiceExt;

    fn valid_document() -> Value {
        serde_json::json!({
            "version": 1,
            "nodes": [{
                "id": "strategy",
                "type": "strategy",
                "data": {
                    "blockId": "strategy",
                    "eyebrow": "STRATEGY",
                    "title": "Strategy",
                    "subtitle": "Custom strategy code",
                    "icon": "code",
                    "tag": "CODE",
                    "value": "01",
                    "acceptsInput": true,
                    "code": ""
                }
            }],
            "edges": [],
            "initialCapital": 10000
        })
    }

    #[test]
    fn strategy_names_are_trimmed_and_bounded() {
        assert_eq!(
            validate_strategy_name("  Mean reversion  ".to_owned()).unwrap(),
            "Mean reversion"
        );
        assert!(validate_strategy_name("  ".to_owned()).is_err());
        assert!(validate_strategy_name("x".repeat(121)).is_err());
    }

    #[test]
    fn valid_versioned_documents_are_normalized() {
        let document = validate_document(valid_document()).unwrap();
        assert_eq!(document["version"], 1);
        assert_eq!(document["initialCapital"].as_f64(), Some(10000.0));
        assert_eq!(document["nodes"][0]["data"]["blockId"], "strategy");
    }

    #[test]
    fn unsupported_versions_and_unknown_top_level_fields_are_rejected() {
        let mut document = valid_document();
        document["version"] = Value::from(2);
        assert!(validate_document(document).is_err());

        let mut document = valid_document();
        document["viewport"] = serde_json::json!({"zoom": 1});
        assert!(validate_document(document).is_err());
    }

    #[test]
    fn invalid_node_ids_and_dangling_connections_are_rejected() {
        let mut document = valid_document();
        document["nodes"][0]["id"] = Value::from("");
        assert!(validate_document(document).is_err());

        let mut document = valid_document();
        document["edges"] = serde_json::json!([{
            "id": "edge-1",
            "source": "missing",
            "target": "strategy"
        }]);
        assert!(validate_document(document).is_err());
    }

    #[test]
    fn invalid_capital_and_node_data_are_rejected() {
        let mut document = valid_document();
        document["initialCapital"] = Value::from(-1);
        assert!(validate_document(document).is_err());

        let mut document = valid_document();
        document["nodes"][0]["data"]["value"] = Value::Null;
        assert!(validate_document(document).is_err());

        let mut document = valid_document();
        document["nodes"][0]["data"]["icon"] = Value::from("unknown-icon");
        assert!(validate_document(document).is_err());
    }

    #[test]
    fn endpoint_ids_are_uuid_typed() {
        assert!(Uuid::parse_str("2d9bfdfb-54d8-4eb6-87d1-1dc4a1766da1").is_ok());
        assert!(Uuid::parse_str("not-a-uuid").is_err());
    }

    #[tokio::test]
    async fn database_backed_health_and_strategy_crud() {
        let Ok(database_url) = std::env::var("STRATEGY_LAB_TEST_DATABASE_URL") else {
            eprintln!("Skipping PostgreSQL CRUD test; STRATEGY_LAB_TEST_DATABASE_URL is unset.");
            return;
        };
        let pool = PgPoolOptions::new()
            .max_connections(2)
            .connect(&database_url)
            .await
            .expect("connect to the isolated Strategy Lab test database");
        sqlx::query("CREATE SCHEMA IF NOT EXISTS strategy_lab")
            .execute(&pool)
            .await
            .expect("create schema in the isolated Strategy Lab test database");
        sqlx::migrate!("./migrations")
            .run(&pool)
            .await
            .expect("apply migrations to the isolated test database");
        let app = router(pool.clone());

        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/strategy-lab/strategies/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);

        let name = format!("integration-{}", Uuid::new_v4());
        let response = app
            .clone()
            .oneshot(json_request(
                "POST",
                "/api/strategy-lab/strategies",
                serde_json::json!({ "name": name.clone(), "document": valid_document() }),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let created = response_json(response).await;
        let id = created["id"].as_str().unwrap().to_owned();
        assert_eq!(created["revision"], 1);

        let response = app
            .clone()
            .oneshot(json_request(
                "POST",
                "/api/strategy-lab/strategies",
                serde_json::json!({ "name": name.to_uppercase(), "document": valid_document() }),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT);

        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/strategy-lab/strategies")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let listed = response_json(response).await;
        assert!(
            listed
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["id"] == id)
        );

        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/strategy-lab/strategies/{id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response_json(response).await["id"], id);

        let response = app
            .clone()
            .oneshot(json_request(
                "PUT",
                &format!("/api/strategy-lab/strategies/{id}"),
                serde_json::json!({
                    "expectedRevision": 1,
                    "document": {
                        "version": 1,
                        "nodes": [{
                            "id": "strategy",
                            "type": "strategy",
                            "data": {
                                "blockId": "strategy",
                                "eyebrow": "STRATEGY",
                                "title": "Strategy",
                                "subtitle": "Custom strategy code",
                                "icon": "code",
                                "tag": "CODE",
                                "value": "01",
                                "acceptsInput": true,
                                "code": "return 1"
                            }
                        }],
                        "edges": [],
                        "initialCapital": 10000
                    }
                }),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let updated = response_json(response).await;
        assert_eq!(updated["revision"], 2);
        assert_eq!(updated["document"]["nodes"][0]["data"]["code"], "return 1");

        let response = app
            .clone()
            .oneshot(json_request(
                "PUT",
                &format!("/api/strategy-lab/strategies/{id}"),
                serde_json::json!({
                    "expectedRevision": 1,
                    "name": "stale update"
                }),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT);

        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!("/api/strategy-lab/strategies/{id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);

        let response = app
            .oneshot(
                Request::builder()
                    .uri(format!("/api/strategy-lab/strategies/{id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        pool.close().await;
    }

    fn json_request(method: &str, uri: &str, body: Value) -> Request<Body> {
        Request::builder()
            .method(method)
            .uri(uri)
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    }

    async fn response_json(response: Response) -> Value {
        let bytes = to_bytes(response.into_body(), MAX_REQUEST_BYTES)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }
}
