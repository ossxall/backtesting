use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path as AxumPath, Request, State, rejection::JsonRejection},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use uuid::Uuid;

const MAX_REQUEST_BYTES: usize = 2_000_000;
const MAX_NAME_CHARACTERS: usize = 120;
const MAX_DESCRIPTION_CHARACTERS: usize = 2_000;
const MAX_CONTRACT_CHARACTERS: usize = 200_000;
const CONTRACT_SCHEMA_VERSION: i16 = 3;
#[derive(Clone)]
struct AppState {
    pool: PgPool,
    compiler_client: Client,
    compiler_url: String,
}

pub fn router(pool: PgPool, compiler_client: Client, compiler_url: String) -> Router {
    Router::new()
        .route("/api/indicator-lab/indicators/health", get(health))
        .route(
            "/api/indicator-lab/indicators/publish-indicator",
            post(publish_indicator),
        )
        .route(
            "/api/indicator-lab/indicators/get-indicators",
            get(list_indicators),
        )
        .route(
            "/api/indicator-lab/indicators/get-indicator/{id}",
            get(get_indicator),
        )
        .route(
            "/api/indicator-lab/indicators/get-indicator-by-code-id/{code_id}",
            get(get_indicator_by_code_id),
        )
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
        .layer(middleware::from_fn(no_store))
        .with_state(AppState {
            pool,
            compiler_client,
            compiler_url,
        })
}

async fn no_store(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    response
}

async fn health(State(state): State<AppState>) -> Result<StatusCode, ApiError> {
    sqlx::query("SELECT 1")
        .execute(&state.pool)
        .await
        .map_err(database_error)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct IndicatorSummary {
    id: Uuid,
    code_id: String,
    name: String,
    description: String,
    sha256: String,
    contract_schema_version: i16,
    output_schema: Option<serde_json::Value>,
    created_at: String,
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct IndicatorRecord {
    id: Uuid,
    code_id: String,
    name: String,
    description: String,
    sha256: String,
    contract_schema_version: i16,
    output_schema: Option<serde_json::Value>,
    contract_ts: String,
    created_at: String,
}

async fn list_indicators(
    State(state): State<AppState>,
) -> Result<Json<Vec<IndicatorSummary>>, ApiError> {
    let indicators = sqlx::query_as::<_, IndicatorSummary>(
        "SELECT id, code_id, name, description, source_sha256 AS sha256, \
         contract_schema_version, output_schema, created_at::text AS created_at \
         FROM indicator_lab.catalog ORDER BY created_at DESC, id",
    )
    .fetch_all(&state.pool)
    .await
    .map_err(database_error)?;
    Ok(Json(indicators))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PublishIndicator {
    code_id: String,
    name: String,
    #[serde(default)]
    description: String,
    contract_ts: String,
}

async fn publish_indicator(
    State(state): State<AppState>,
    request: Result<Json<PublishIndicator>, JsonRejection>,
) -> Result<(StatusCode, Json<IndicatorSummary>), ApiError> {
    let Json(request) = parse_json(request)?;
    let code_id = validate_code_id(request.code_id)?;
    let name = validate_name(request.name)?;
    let description = validate_description(request.description)?;
    validate_contract_source(&request.contract_ts)?;

    let (contract_schema_version, output_schema) =
        validate_with_compiler(&state, &request.contract_ts).await?;
    let sha256 = hash_source(&request.contract_ts);
    let indicator = sqlx::query_as::<_, IndicatorSummary>(
        "INSERT INTO indicator_lab.catalog \
         (id, code_id, name, description, contract_ts, source_sha256, contract_schema_version, output_schema) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
         RETURNING id, code_id, name, description, source_sha256 AS sha256, \
         contract_schema_version, output_schema, created_at::text AS created_at",
    )
    .bind(Uuid::new_v4())
    .bind(code_id)
    .bind(name)
    .bind(description)
    .bind(request.contract_ts)
    .bind(sha256)
    .bind(contract_schema_version)
    .bind(output_schema)
    .fetch_one(&state.pool)
    .await
    .map_err(database_error)?;

    Ok((StatusCode::CREATED, Json(indicator)))
}

async fn get_indicator(
    State(state): State<AppState>,
    AxumPath(raw_id): AxumPath<String>,
) -> Result<Json<IndicatorRecord>, ApiError> {
    let id = parse_id(&raw_id)?;
    let indicator = sqlx::query_as::<_, IndicatorRecord>(
        "SELECT id, code_id, name, description, source_sha256 AS sha256, \
         contract_schema_version, output_schema, contract_ts, created_at::text AS created_at \
         FROM indicator_lab.catalog WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await
    .map_err(database_error)?
    .ok_or_else(ApiError::not_found)?;
    Ok(Json(indicator))
}

async fn get_indicator_by_code_id(
    State(state): State<AppState>,
    AxumPath(raw_code_id): AxumPath<String>,
) -> Result<Json<IndicatorRecord>, ApiError> {
    validate_lookup_code_id(&raw_code_id)?;
    let indicator = sqlx::query_as::<_, IndicatorRecord>(
        "SELECT id, code_id, name, description, source_sha256 AS sha256, \
         contract_schema_version, output_schema, contract_ts, created_at::text AS created_at \
         FROM indicator_lab.catalog WHERE lower(code_id) = lower($1)",
    )
    .bind(raw_code_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(database_error)?
    .ok_or_else(ApiError::not_found)?;
    Ok(Json(indicator))
}

async fn validate_with_compiler(
    state: &AppState,
    source: &str,
) -> Result<(i16, Option<serde_json::Value>), ApiError> {
    let response = state
        .compiler_client
        .post(&state.compiler_url)
        .json(&serde_json::json!({ "source": source }))
        .send()
        .await
        .map_err(|error| {
            eprintln!("[indicators-service] compiler request failed: {error}");
            ApiError::compiler_unavailable()
        })?;

    if !response.status().is_success() {
        eprintln!(
            "[indicators-service] compiler returned HTTP {}",
            response.status()
        );
        return Err(ApiError::compiler_unavailable());
    }

    let result: serde_json::Value = response.json().await.map_err(|error| {
        eprintln!("[indicators-service] compiler returned invalid JSON: {error}");
        ApiError::compiler_unavailable()
    })?;
    if result.get("ok").and_then(serde_json::Value::as_bool) == Some(true) {
        let compiled = result
            .get("result")
            .and_then(serde_json::Value::as_object)
            .ok_or_else(ApiError::compiler_unavailable)?;
        let schema_version = compiled
            .get("schemaVersion")
            .and_then(serde_json::Value::as_i64)
            .and_then(|version| i16::try_from(version).ok())
            .filter(|version| is_supported_publication_schema_version(*version))
            .ok_or_else(ApiError::compiler_unavailable)?;
        let expected_keys: &[&str] = &["schemaVersion", "outputSchema", "outputs", "visual"];
        if compiled.len() != expected_keys.len()
            || expected_keys.iter().any(|key| !compiled.contains_key(*key))
            || compiled
                .get("outputs")
                .and_then(serde_json::Value::as_object)
                .is_none()
            || !compiled.contains_key("visual")
        {
            return Err(ApiError::compiler_unavailable());
        }
        let schema = compiled
            .get("outputSchema")
            .ok_or_else(ApiError::compiler_unavailable)?;
        if !is_valid_output_schema(schema) {
            return Err(ApiError::compiler_unavailable());
        }
        let Some(schema_keys) = schema.as_object() else {
            return Err(ApiError::compiler_unavailable());
        };
        let Some(output_keys) = compiled
            .get("outputs")
            .and_then(serde_json::Value::as_object)
        else {
            return Err(ApiError::compiler_unavailable());
        };
        if schema_keys.len() != output_keys.len()
            || schema_keys.keys().any(|key| !output_keys.contains_key(key))
        {
            return Err(ApiError::compiler_unavailable());
        }
        let output_schema = Some(schema.clone());
        return Ok((schema_version, output_schema));
    }

    let errors = result
        .get("errors")
        .and_then(serde_json::Value::as_array)
        .map(|errors| {
            errors
                .iter()
                .filter_map(serde_json::Value::as_str)
                .collect::<Vec<_>>()
                .join("\n")
        })
        .filter(|errors| !errors.is_empty())
        .unwrap_or_else(|| "The contract did not pass compiler validation.".to_owned());
    Err(ApiError::invalid_contract(errors))
}

fn is_valid_output_schema(value: &serde_json::Value) -> bool {
    let Some(schema) = value.as_object() else {
        return false;
    };
    schema.iter().all(|(name, descriptor)| {
        let Some(descriptor) = descriptor.as_object() else {
            return false;
        };
        name.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
            && name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            && descriptor.len() == 3
            && descriptor.get("kind").and_then(serde_json::Value::as_str) == Some("series")
            && descriptor
                .get("valueType")
                .and_then(serde_json::Value::as_str)
                == Some("number")
            && descriptor
                .get("nullable")
                .is_some_and(serde_json::Value::is_boolean)
    })
}

fn validate_name(name: String) -> Result<String, ApiError> {
    let name = name.trim().to_owned();
    let length = name.chars().count();
    if length == 0 || length > MAX_NAME_CHARACTERS {
        return Err(ApiError::bad_request(
            "Indicator names must contain between 1 and 120 characters.",
        ));
    }
    Ok(name)
}

fn validate_code_id(code_id: String) -> Result<String, ApiError> {
    let length = code_id.len();
    if length == 0
        || length > 120
        || !code_id
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_uppercase)
        || !code_id
            .as_bytes()
            .last()
            .is_some_and(u8::is_ascii_alphanumeric)
        || !code_id
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
    {
        return Err(ApiError::bad_request(
            "codeId must contain 1 to 120 uppercase ASCII letters, numbers, or underscores; start with a letter; and end with a letter or number.",
        ));
    }
    Ok(code_id)
}

fn validate_lookup_code_id(code_id: &str) -> Result<(), ApiError> {
    let bytes = code_id.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 120
        || !bytes[0].is_ascii_alphanumeric()
        || !bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    {
        return Err(ApiError::bad_request(
            "codeId is not a valid catalog lookup key.",
        ));
    }
    Ok(())
}

fn validate_description(description: String) -> Result<String, ApiError> {
    if description.chars().count() > MAX_DESCRIPTION_CHARACTERS {
        return Err(ApiError::bad_request(
            "Indicator descriptions cannot exceed 2,000 characters.",
        ));
    }
    Ok(description.trim().to_owned())
}

fn validate_contract_source(source: &str) -> Result<(), ApiError> {
    if source.trim().is_empty() {
        return Err(ApiError::bad_request("Contract source must not be empty."));
    }
    if source.chars().count() > MAX_CONTRACT_CHARACTERS {
        return Err(ApiError::payload_too_large(
            "Contract source exceeds the 200,000 character limit.",
        ));
    }
    Ok(())
}

fn is_supported_publication_schema_version(version: i16) -> bool {
    version == CONTRACT_SCHEMA_VERSION
}

fn hash_source(source: &str) -> String {
    let digest = Sha256::digest(source.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn parse_id(raw_id: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(raw_id).map_err(|_| ApiError::bad_request("Indicator IDs must be valid UUIDs."))
}

fn parse_json<T>(request: Result<Json<T>, JsonRejection>) -> Result<Json<T>, ApiError> {
    request.map_err(|rejection| {
        let status = rejection.status();
        if status == StatusCode::PAYLOAD_TOO_LARGE {
            ApiError::payload_too_large("Request body exceeds the 2 MB limit.")
        } else {
            ApiError::bad_request(format!("Invalid JSON request: {}", rejection.body_text()))
        }
    })
}

fn database_error(error: sqlx::Error) -> ApiError {
    if let sqlx::Error::Database(database_error) = &error
        && database_error.code().as_deref() == Some("23505")
    {
        return match database_error.constraint() {
            Some("indicators_name_unique_ci") => ApiError::duplicate_name(),
            Some("indicators_source_sha256_unique") => ApiError::duplicate_contract(),
            Some("indicators_code_id_unique_ci") => ApiError::duplicate_code_id(),
            _ => ApiError::conflict("An indicator with these unique fields already exists."),
        };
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
    eprintln!("[indicators-service] database request failed: {error}");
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

    fn invalid_contract(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            code: "invalid_contract",
            message: message.into(),
        }
    }

    fn not_found() -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "indicator_not_found",
            message: "Indicator not found.".to_owned(),
        }
    }

    fn duplicate_name() -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "duplicate_name",
            message: "An indicator with this name is already published.".to_owned(),
        }
    }

    fn duplicate_contract() -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "duplicate_hash",
            message: "This contract source is already published.".to_owned(),
        }
    }

    fn duplicate_code_id() -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "duplicate_code_id",
            message: "An indicator with this codeId is already published.".to_owned(),
        }
    }

    fn conflict(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "conflict",
            message: message.into(),
        }
    }

    fn compiler_unavailable() -> Self {
        Self {
            status: StatusCode::BAD_GATEWAY,
            code: "compiler_unavailable",
            message: "The contract compiler is unavailable. The indicator was not published."
                .to_owned(),
        }
    }

    fn unavailable() -> Self {
        Self {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: "database_unavailable",
            message:
                "The catalog database is temporarily unavailable. The indicator was not published."
                    .to_owned(),
        }
    }

    fn internal() -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "internal_error",
            message: "The indicators service could not complete the request.".to_owned(),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = Json(ErrorResponse {
            code: self.code,
            message: self.message,
        });
        (self.status, body).into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn indicator_names_are_trimmed_and_bounded() {
        assert_eq!(validate_name("  MACD  ".to_owned()).unwrap(), "MACD");
        assert!(validate_name("  ".to_owned()).is_err());
        assert!(validate_name("x".repeat(MAX_NAME_CHARACTERS + 1)).is_err());
    }

    #[test]
    fn descriptions_are_trimmed_and_bounded() {
        assert_eq!(
            validate_description("  Momentum indicator  ".to_owned()).unwrap(),
            "Momentum indicator"
        );
        assert!(validate_description("x".repeat(MAX_DESCRIPTION_CHARACTERS + 1)).is_err());
    }

    #[test]
    fn new_code_ids_follow_the_uppercase_stable_key_format() {
        assert_eq!(
            validate_code_id("RSI_WITH_EMA_9_V1".to_owned()).unwrap(),
            "RSI_WITH_EMA_9_V1"
        );
        assert_eq!(validate_code_id("A".to_owned()).unwrap(), "A");
        assert_eq!(validate_code_id("A__B9".to_owned()).unwrap(), "A__B9");
        assert_eq!(validate_code_id("A".repeat(120)).unwrap().len(), 120);
        assert!(validate_code_id("".to_owned()).is_err());
        assert!(validate_code_id("_private".to_owned()).is_err());
        assert!(validate_code_id("9PRIVATE".to_owned()).is_err());
        assert!(validate_code_id("PRIVATE_".to_owned()).is_err());
        assert!(validate_code_id("private".to_owned()).is_err());
        assert!(validate_code_id("HAS-HYPHEN".to_owned()).is_err());
        assert!(validate_code_id("HAS.PERIOD".to_owned()).is_err());
        assert!(validate_code_id("has space".to_owned()).is_err());
        assert!(validate_code_id("éclair".to_owned()).is_err());
        assert!(validate_code_id("a".repeat(121)).is_err());
    }

    #[test]
    fn catalog_lookup_still_accepts_immutable_legacy_code_ids() {
        assert!(validate_lookup_code_id("legacy_2d9bfdfb-54d8-4eb6-87d1-1dc4a1766da1").is_ok());
        assert!(validate_lookup_code_id("RSI_v1").is_ok());
        assert!(validate_lookup_code_id("_invalid").is_err());
        assert!(validate_lookup_code_id("has space").is_err());
    }

    #[test]
    fn source_must_be_present_and_within_the_limit() {
        assert!(validate_contract_source("export function createIndicator() {}").is_ok());
        assert!(validate_contract_source("  ").is_err());
        assert!(validate_contract_source(&"x".repeat(MAX_CONTRACT_CHARACTERS + 1)).is_err());
    }

    #[test]
    fn new_publications_only_accept_contract_schema_v3() {
        assert!(is_supported_publication_schema_version(3));
        assert!(!is_supported_publication_schema_version(1));
        assert!(!is_supported_publication_schema_version(2));
        assert!(!is_supported_publication_schema_version(4));
    }

    #[test]
    fn compiler_output_schema_must_use_the_v3_descriptor_shape() {
        assert!(is_valid_output_schema(&serde_json::json!({
            "rsi": {
                "kind": "series",
                "valueType": "number",
                "nullable": true
            }
        })));
        assert!(is_valid_output_schema(&serde_json::json!({})));
        assert!(!is_valid_output_schema(&serde_json::json!({
            "bad-key": {
                "kind": "series",
                "valueType": "number",
                "nullable": true
            }
        })));
        assert!(!is_valid_output_schema(&serde_json::json!({
            "rsi": {
                "kind": "series",
                "valueType": "number",
                "nullable": true,
                "optional": true
            }
        })));
    }

    #[test]
    fn sha256_is_stable_and_uses_exact_source_bytes() {
        assert_eq!(
            hash_source("export function run() {}"),
            "71807b0a2eda29892dac6347e550644f984dbce994506c2400ea108dd49c4f18"
        );
        assert_ne!(hash_source("contract"), hash_source("contract\n"));
    }

    #[test]
    fn endpoint_ids_are_uuid_typed() {
        assert!(parse_id("2d9bfdfb-54d8-4eb6-87d1-1dc4a1766da1").is_ok());
        assert!(parse_id("not-a-uuid").is_err());
    }
}
