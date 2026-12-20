use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OptionalExtension, backup::Backup, params};
use serde_json::{Value, json};
use std::{
    fs::{self, OpenOptions},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use crate::utils::unix_now;

const INITIAL_MIGRATION: &str = include_str!("../migrations/0001_initial.sql");
const STATE_MIGRATION: &str = include_str!("../migrations/0002_agent_state.sql");
const CONSENT_REMOVAL_MIGRATION: &str =
    include_str!("../migrations/0003_remove_remote_consents.sql");
const SESSION_MIGRATION: &str = include_str!("../migrations/0004_agent_sessions.sql");
const SESSION_TRANSCRIPTS_MIGRATION: &str =
    include_str!("../migrations/0005_session_transcripts.sql");
const ENGINE_ARCHITECTURE_MIGRATION: &str =
    include_str!("../migrations/0006_engine_architecture.sql");
const MAX_SESSIONS: i64 = 100;

#[derive(Clone)]
pub struct Store {
    connection: Arc<Mutex<Connection>>,
    path: Arc<PathBuf>,
    max_bytes: u64,
}

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct OperationRow {
    pub operation_id: String,
    pub session_id: String,
    pub request_id: String,
    pub request_sha256: String,
    pub protocol_version: String,
    pub status: String,
    pub stage: String,
    pub progress: u8,
    pub deadline_at: i64,
    pub result: Option<Value>,
    pub error: Option<OperationErrorRow>,
}

#[derive(Clone, Debug)]
pub struct OperationErrorRow {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

#[derive(Clone, Debug)]
pub struct PersistedSession {
    pub session_id: String,
    pub is_current: bool,
    pub updated_at: i64,
    pub message_count: usize,
}

#[derive(Clone, Debug)]
pub enum CreateOperation {
    New,
    Existing(OperationRow),
}

impl Store {
    pub fn open(path: &Path, cache_bytes: u64, max_bytes: u64) -> Result<Self> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        if !path.exists() {
            create_private_file(path)?;
        }
        let connection = Connection::open(path)
            .with_context(|| format!("could not open database {}", path.display()))?;
        connection.busy_timeout(Duration::from_secs(5))?;
        connection.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;")?;
        let cache_kib = (cache_bytes / 1024).max(4096);
        connection.pragma_update(None, "cache_size", -(cache_kib as i64))?;
        connection.pragma_update(None, "secure_delete", "ON")?;

        migrate(connection, path)?;
        set_private_permissions(path)?;
        let connection = Connection::open(path)?;
        connection.pragma_update(None, "foreign_keys", "ON")?;
        connection.pragma_update(None, "cache_size", -((cache_bytes / 1024).max(4096) as i64))?;
        connection.pragma_update(None, "secure_delete", "ON")?;
        let store = Self {
            connection: Arc::new(Mutex::new(connection)),
            path: Arc::new(path.to_path_buf()),
            max_bytes,
        };
        store.ensure_capacity(0)?;
        Ok(store)
    }

    pub fn create_session(&self, session_id: &str) -> Result<()> {
        self.ensure_capacity(1024)?;
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        let now = unix_now();
        transaction.execute(
            "UPDATE agent_sessions SET closed_at=?1, updated_at=?1
             WHERE closed_at IS NULL",
            [now],
        )?;
        transaction.execute(
            "INSERT INTO agent_sessions(session_id, created_at, updated_at, transcript_json)
             VALUES (?1, ?2, ?2, '[]')",
            params![session_id, now],
        )?;
        prune_sessions(&transaction)?;
        transaction.commit()?;
        Ok(())
    }

    pub fn current_session_transcript(&self) -> Result<Option<(String, Vec<Value>)>> {
        let connection = self.lock()?;
        let row: Option<(String, String)> = connection
            .query_row(
                "SELECT session_id, transcript_json FROM agent_sessions
                 WHERE closed_at IS NULL ORDER BY session_order DESC LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        row.map(|(session_id, transcript)| Ok((session_id, serde_json::from_str(&transcript)?)))
            .transpose()
    }

    /// Returns session metadata in chronological order for internal memory
    /// analysis. This does not expose closed sessions through the UI API.
    pub fn persisted_sessions(&self) -> Result<Vec<PersistedSession>> {
        let connection = self.lock()?;
        let mut statement = connection.prepare(
            "SELECT session_id, closed_at, updated_at, json_array_length(transcript_json)
             FROM agent_sessions ORDER BY session_order",
        )?;
        let rows = statement.query_map([], |row| {
            let closed_at: Option<i64> = row.get(1)?;
            Ok(PersistedSession {
                session_id: row.get(0)?,
                is_current: closed_at.is_none(),
                updated_at: row.get(2)?,
                message_count: row.get(3)?,
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .context("could not read persisted session metadata")
    }

    pub fn persisted_session(&self, session_id: &str) -> Result<Option<PersistedSession>> {
        let connection = self.lock()?;
        connection
            .query_row(
                "SELECT session_id, closed_at, updated_at, json_array_length(transcript_json)
                 FROM agent_sessions WHERE session_id=?1",
                [session_id],
                |row| {
                    let closed_at: Option<i64> = row.get(1)?;
                    Ok(PersistedSession {
                        session_id: row.get(0)?,
                        is_current: closed_at.is_none(),
                        updated_at: row.get(2)?,
                        message_count: row.get(3)?,
                    })
                },
            )
            .optional()
            .context("could not read persisted session metadata")
    }

    /// Reads only the most recent messages and truncates each message in SQL,
    /// so memory analysis does not load an unbounded persisted transcript.
    pub fn session_transcript_tail(
        &self,
        session_id: &str,
        max_messages: usize,
        max_chars_per_message: usize,
    ) -> Result<Option<Vec<Value>>> {
        let connection = self.lock()?;
        let transcript_exists: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM agent_sessions WHERE session_id=?1)",
            [session_id],
            |row| row.get(0),
        )?;
        if !transcript_exists {
            return Ok(None);
        }
        let mut statement = connection.prepare(
            "SELECT json_object(
                'id', json_extract(value, '$.id'),
                'role', json_extract(value, '$.role'),
                'text', substr(json_extract(value, '$.text'), -?3)
             )
             FROM json_each(
                (SELECT transcript_json FROM agent_sessions WHERE session_id=?1)
             )
             ORDER BY CAST(key AS INTEGER) DESC
             LIMIT ?2",
        )?;
        let rows = statement.query_map(
            params![
                session_id,
                max_messages as i64,
                max_chars_per_message as i64
            ],
            |row| row.get::<_, String>(0),
        )?;
        let json_rows = rows.collect::<rusqlite::Result<Vec<String>>>()?;
        let mut messages = json_rows
            .iter()
            .map(|json| serde_json::from_str(json))
            .collect::<serde_json::Result<Vec<Value>>>()?;
        messages.reverse();
        Ok(Some(messages))
    }

    pub fn session_transcript_chunk(
        &self,
        session_id: &str,
        message_offset: usize,
        max_messages: usize,
        max_chars_per_message: usize,
    ) -> Result<Vec<Value>> {
        let connection = self.lock()?;
        let mut statement = connection.prepare(
            "SELECT json_object(
                'id', json_extract(value, '$.id'),
                'role', json_extract(value, '$.role'),
                'text', substr(json_extract(value, '$.text'), 1, ?4)
             )
             FROM json_each(
                (SELECT transcript_json FROM agent_sessions WHERE session_id=?1)
             )
             WHERE CAST(key AS INTEGER) >= ?2
             ORDER BY CAST(key AS INTEGER) ASC
             LIMIT ?3",
        )?;
        let rows = statement.query_map(
            params![
                session_id,
                message_offset as i64,
                max_messages as i64,
                max_chars_per_message as i64
            ],
            |row| row.get::<_, String>(0),
        )?;
        let json_rows = rows.collect::<rusqlite::Result<Vec<String>>>()?;
        let messages = json_rows
            .iter()
            .map(|json| serde_json::from_str(json))
            .collect::<serde_json::Result<Vec<Value>>>()?;
        Ok(messages)
    }

    #[cfg(test)]
    pub fn append_chat_message(
        &self,
        session_id: &str,
        message_id: &str,
        role: &str,
        text: &str,
    ) -> Result<bool> {
        self.ensure_capacity(text.len().saturating_mul(2).saturating_add(1024) as u64)?;
        let connection = self.lock()?;
        append_chat_message(&connection, session_id, message_id, role, text)
    }

    pub fn touch_session(&self, session_id: &str) -> Result<bool> {
        let connection = self.lock()?;
        let changed = connection.execute(
            "UPDATE agent_sessions SET updated_at=?2
             WHERE session_id=?1 AND closed_at IS NULL",
            params![session_id, unix_now()],
        )?;
        Ok(changed != 0)
    }

    pub fn create_operation(
        &self,
        operation_id: &str,
        session_id: &str,
        request_id: &str,
        request_hash: &str,
        deadline_at: i64,
        profile: &str,
        provider_id: &str,
        model_id: &str,
        provider_contract: &str,
        engine_contract: &str,
        user_message: &str,
    ) -> Result<CreateOperation> {
        self.ensure_capacity(4096 + user_message.len() as u64)?;
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        let existing = transaction
            .query_row(
                "SELECT operation_id, session_id, request_id, request_sha256,
                        protocol_version, status, stage, progress, deadline_at,
                        error_code, error_message, error_retryable
                 FROM operations WHERE session_id=?1 AND request_id=?2",
                params![session_id, request_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, String>(6)?,
                        row.get::<_, u8>(7)?,
                        row.get::<_, i64>(8)?,
                        row.get::<_, Option<String>>(9)?,
                        row.get::<_, Option<String>>(10)?,
                        row.get::<_, bool>(11)?,
                    ))
                },
            )
            .optional()?;
        if let Some((
            id,
            session,
            request,
            old_hash,
            version,
            status,
            stage,
            progress,
            deadline,
            code,
            message,
            retryable,
        )) = existing
        {
            if old_hash != request_hash {
                bail!("request_id has already been used with a different request body");
            }
            return Ok(CreateOperation::Existing(load_operation_by_id(
                &transaction,
                &id,
                &session,
                &request,
                &old_hash,
                &version,
                &status,
                &stage,
                progress,
                deadline,
                code,
                message,
                retryable,
            )?));
        }
        let now = unix_now();
        transaction.execute(
            "INSERT INTO operations (
                operation_id, session_id, request_id, request_sha256,
                protocol_version, operation_kind, status, stage, progress,
                deadline_at, last_progress_at, provider_profile, provider_id,
                model_id, provider_contract_version, engine_contract_version,
                created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, '1', 'user_request', 'queued', 'queued', 0,
                       ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?6, ?6)",
            params![
                operation_id,
                session_id,
                request_id,
                request_hash,
                deadline_at,
                now,
                profile,
                provider_id,
                model_id,
                provider_contract,
                engine_contract
            ],
        )?;
        if !user_message.is_empty()
            && !append_chat_message(&transaction, session_id, request_id, "user", user_message)?
        {
            bail!("agent session is no longer active");
        }
        transaction.commit()?;
        Ok(CreateOperation::New)
    }

    pub fn find_request(
        &self,
        session_id: &str,
        request_id: &str,
        request_hash: &str,
    ) -> Result<Option<OperationRow>> {
        let connection = self.lock()?;
        let existing = connection
            .query_row(
                "SELECT operation_id, request_sha256 FROM operations
                 WHERE session_id=?1 AND request_id=?2",
                params![session_id, request_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?;
        let Some((operation_id, existing_hash)) = existing else {
            return Ok(None);
        };
        if existing_hash != request_hash {
            bail!("request_id has already been used with a different request body");
        }
        read_operation(&connection, session_id, &operation_id)
    }

    pub fn get_operation(
        &self,
        session_id: &str,
        operation_id: &str,
    ) -> Result<Option<OperationRow>> {
        let connection = self.lock()?;
        read_operation(&connection, session_id, operation_id)
    }

    pub fn update_stage(&self, operation_id: &str, stage: &str, progress: u8) -> Result<()> {
        let connection = self.lock()?;
        connection.execute(
            "UPDATE operations SET stage=?2, progress=?3, last_progress_at=?4,
             updated_at=?4 WHERE operation_id=?1 AND status IN ('queued','running')",
            params![operation_id, stage, progress, unix_now()],
        )?;
        Ok(())
    }

    pub fn update_operation_provider(
        &self,
        operation_id: &str,
        provider_id: &str,
        model_id: &str,
        provider_contract: &str,
    ) -> Result<()> {
        let connection = self.lock()?;
        connection.execute(
            "UPDATE operations SET provider_id=?2, model_id=?3,
             provider_contract_version=?4, updated_at=?5
             WHERE operation_id=?1 AND status IN ('queued','running')",
            params![
                operation_id,
                provider_id,
                model_id,
                provider_contract,
                unix_now()
            ],
        )?;
        Ok(())
    }

    pub fn expire_operation(&self, session_id: &str, operation_id: &str) -> Result<()> {
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        let now = unix_now();
        transaction.execute(
            "UPDATE operations SET status='expired', stage='expired', progress=0,
             error_code='proposal_expired', error_message='Proposal has expired',
             error_retryable=0, updated_at=?3, last_progress_at=?3
             WHERE operation_id=?1 AND session_id=?2
               AND status IN ('awaiting_user','completed')",
            params![operation_id, session_id, now],
        )?;
        transaction.execute(
            "DELETE FROM operation_results WHERE operation_id=?1",
            [operation_id],
        )?;
        transaction.execute(
            "UPDATE approvals SET status='invalidated'
             WHERE operation_id=?1 AND status IN ('pending','recorded')",
            [operation_id],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn mark_running(&self, operation_id: &str) -> Result<()> {
        let connection = self.lock()?;
        connection.execute(
            "UPDATE operations SET status='running', stage='interpret', progress=5,
             last_progress_at=?2, updated_at=?2
             WHERE operation_id=?1 AND status='queued'",
            params![operation_id, unix_now()],
        )?;
        Ok(())
    }

    pub fn finish(
        &self,
        operation_id: &str,
        status: &str,
        stage: &str,
        result: Option<&Value>,
        error: Option<&OperationErrorRow>,
        result_ttl_seconds: u64,
    ) -> Result<()> {
        let public_result = result.map(|value| {
            let mut value = value.clone();
            if let Some(object) = value.as_object_mut() {
                object.remove("pending_accumulation");
            }
            value
        });
        let result_bytes = result
            .map(serde_json::to_vec)
            .transpose()?
            .map_or(0, |value| value.len().saturating_mul(2));
        self.ensure_capacity(result_bytes.saturating_add(4096) as u64)?;
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        let session_id: Option<String> = transaction
            .query_row(
                "SELECT session_id FROM operations WHERE operation_id=?1",
                [operation_id],
                |row| row.get(0),
            )
            .optional()?;
        let now = unix_now();
        let progress = if status == "completed" || status == "awaiting_user" {
            100
        } else {
            0
        };
        let result_expires_at = now.saturating_add(result_ttl_seconds as i64);
        let changed = transaction.execute(
            "UPDATE operations SET status=?2, stage=?3, progress=?4,
             error_code=?5, error_message=?6, error_retryable=?7,
             deadline_at=CASE WHEN ?9 THEN ?10 ELSE deadline_at END,
             last_progress_at=?8, updated_at=?8
             WHERE operation_id=?1
               AND status IN ('queued','running','awaiting_user')",
            params![
                operation_id,
                status,
                stage,
                progress,
                error.map(|value| value.code.as_str()),
                error.map(|value| value.message.as_str()),
                error.map(|value| value.retryable).unwrap_or(false),
                now,
                result.is_some(),
                result_expires_at,
            ],
        )?;
        if changed != 0
            && let Some(value) = public_result.as_ref()
        {
            transaction.execute(
                "INSERT INTO operation_results(operation_id, result_json, expires_at)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(operation_id) DO UPDATE SET
                   result_json=excluded.result_json, expires_at=excluded.expires_at",
                params![
                    operation_id,
                    serde_json::to_string(value)?,
                    result_expires_at
                ],
            )?;
        }
        if changed != 0
            && let Some(session_id) = session_id
            && let Some(message) = result
                .and_then(|value| value.get("message").and_then(Value::as_str))
                .or_else(|| error.map(|value| value.message.as_str()))
        {
            let proposal = result
                .filter(|value| value.get("kind").and_then(Value::as_str) == Some("proposal"))
                .and_then(|value| value.get("proposal"));
            let mut metadata = json!({"operation_id": operation_id});
            if let Some(proposal) = proposal {
                metadata["proposal"] = proposal.clone();
                metadata["proposal_state"] = json!("pending");
                if let Some(code) = result.and_then(|value| value.get("generated_code")) {
                    metadata["generated_code"] = code.clone();
                }
                if let Some(base_content) = result.and_then(|value| value.get("base_content")) {
                    metadata["base_content"] = base_content.clone();
                }
                if let Some(request_text) = result.and_then(|value| value.get("request_text")) {
                    metadata["request_text"] = request_text.clone();
                }
            }
            if let Some(value) = result.and_then(|value| value.get("ui_preset")) {
                metadata["ui_preset"] = value.clone();
            }
            if let Some(value) = result.and_then(|value| value.get("target_file")) {
                metadata["target_file"] = value.clone();
            }
            if let Some(value) = result.and_then(|value| value.get("pending_accumulation")) {
                metadata["pending_accumulation"] = value.clone();
            }
            if metadata.as_object().is_some_and(|object| object.len() > 1) {
                append_chat_message_with_metadata(
                    &transaction,
                    &session_id,
                    &format!("{operation_id}-assistant"),
                    "assistant",
                    message,
                    &metadata,
                )?;
            } else {
                append_chat_message(
                    &transaction,
                    &session_id,
                    &format!("{operation_id}-assistant"),
                    "assistant",
                    message,
                )?;
            }
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn cancel(
        &self,
        session_id: &str,
        operation_id: &str,
    ) -> Result<Option<(OperationRow, bool)>> {
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        let now = unix_now();
        let changed = transaction.execute(
            "UPDATE operations SET status='cancelled', stage='cancelled', progress=0,
             error_code='cancelled', error_message='Operation cancelled by user',
             error_retryable=0,
             updated_at=?3, last_progress_at=?3
             WHERE operation_id=?1 AND session_id=?2
               AND status IN ('queued','running','awaiting_user')",
            params![operation_id, session_id, now],
        )?;
        if changed != 0 {
            transaction.execute(
                "DELETE FROM operation_results WHERE operation_id=?1",
                [operation_id],
            )?;
            transaction.execute(
                "UPDATE approvals SET status='invalidated'
                 WHERE operation_id=?1 AND status IN ('pending','recorded')",
                [operation_id],
            )?;
            append_chat_message(
                &transaction,
                session_id,
                &format!("{operation_id}-cancelled"),
                "assistant",
                "Operation cancelled by user",
            )?;
        }
        let operation = read_operation(&transaction, session_id, operation_id)?;
        transaction.commit()?;
        Ok(operation.map(|operation| (operation, changed != 0)))
    }

    pub fn count_active_operations(&self) -> Result<usize> {
        let connection = self.lock()?;
        Ok(connection.query_row(
            "SELECT count(*) FROM operations WHERE status IN ('queued','running')",
            [],
            |row| row.get::<_, usize>(0),
        )?)
    }

    pub fn record_approval(
        &self,
        session_id: &str,
        operation_id: &str,
        decision: &str,
        action: &str,
        proposal_id: &str,
        proposal_hash: &str,
        base_revision: &str,
        ttl_seconds: u64,
    ) -> Result<bool> {
        self.ensure_capacity(2048)?;
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        let operation = read_operation(&transaction, session_id, operation_id)?;
        let Some(operation) = operation else {
            return Ok(false);
        };
        if operation.status != "awaiting_user" {
            bail!("operation is not awaiting approval");
        }
        if operation.deadline_at <= unix_now() {
            bail!("approval has expired");
        }
        let Some(result) = operation.result else {
            bail!("operation proposal has expired");
        };
        let Some(proposal) = result.get("proposal") else {
            bail!("operation does not contain a proposal");
        };
        if proposal.get("proposal_id").and_then(Value::as_str) != Some(proposal_id)
            || proposal.get("proposal_sha256").and_then(Value::as_str) != Some(proposal_hash)
            || proposal.get("base_revision").and_then(Value::as_str) != Some(base_revision)
        {
            bail!("approval does not match the proposal currently awaiting review");
        }
        let already_used: bool = transaction.query_row(
            "SELECT EXISTS(
               SELECT 1 FROM approvals WHERE operation_id=?1 AND action=?2
             )",
            params![operation_id, action],
            |row| row.get(0),
        )?;
        if already_used {
            bail!("approval for this action has already been recorded");
        }
        let now = unix_now();
        transaction.execute(
            "INSERT INTO approvals(
                approval_id, operation_id, action, proposal_id, proposal_sha256,
                base_revision, decision, status, expires_at, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                uuid::Uuid::new_v4().to_string(),
                operation_id,
                action,
                proposal_id,
                proposal_hash,
                base_revision,
                decision,
                if decision == "approve" {
                    "recorded"
                } else {
                    "rejected"
                },
                now.saturating_add(ttl_seconds as i64),
                now
            ],
        )?;
        let (user_message, assistant_message) = if decision == "approve" {
            (
                "Approve the proposed change.",
                "Approval recorded; the UI will validate and apply the proposal.",
            )
        } else {
            ("Reject the proposed change.", "The proposal was rejected.")
        };
        append_chat_message(
            &transaction,
            session_id,
            &format!("{operation_id}-{action}-approval-user"),
            "user",
            user_message,
        )?;
        append_chat_message(
            &transaction,
            session_id,
            &format!("{operation_id}-{action}-approval-assistant"),
            "assistant",
            assistant_message,
        )?;
        set_proposal_state(
            &transaction,
            session_id,
            operation_id,
            if decision == "approve" {
                "approved"
            } else {
                "rejected"
            },
        )?;
        transaction.commit()?;
        Ok(true)
    }

    pub fn interrupted_operations(&self) -> Result<()> {
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        let interrupted = {
            let mut statement = transaction.prepare(
                "SELECT operation_id, session_id FROM operations
                 WHERE status IN ('queued','running')",
            )?;
            statement
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        transaction.execute(
            "UPDATE approvals SET status='invalidated'
             WHERE status IN ('pending','recorded')
               AND operation_id IN (
                 SELECT operation_id FROM operations
                 WHERE status IN ('queued','running')
               )",
            [],
        )?;
        transaction.execute(
            "UPDATE operations SET status='failed', stage='interrupted',
              error_code='agent_restarted',
              error_message='Operation interrupted by agent restart',
              updated_at=?1, last_progress_at=?1
              WHERE status IN ('queued','running')",
            [unix_now()],
        )?;
        for (operation_id, session_id) in interrupted {
            append_chat_message(
                &transaction,
                &session_id,
                &format!("{operation_id}-interrupted"),
                "assistant",
                "Operation interrupted by agent restart",
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn extend_pending_proposal_ttl(&self, ttl_seconds: u64) -> Result<()> {
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        let ttl_seconds = ttl_seconds.min(i64::MAX as u64) as i64;
        transaction.execute(
            "UPDATE operations
             SET deadline_at=MAX(deadline_at, updated_at + ?1)
             WHERE status='awaiting_user'
               AND EXISTS (
                 SELECT 1 FROM operation_results
                 WHERE operation_results.operation_id=operations.operation_id
               )",
            [ttl_seconds],
        )?;
        transaction.execute(
            "UPDATE operation_results
             SET expires_at=MAX(
               expires_at,
               (SELECT operations.updated_at + ?1
                FROM operations
                WHERE operations.operation_id=operation_results.operation_id
                  AND operations.status='awaiting_user')
             )
             WHERE operation_id IN (
               SELECT operation_id FROM operations WHERE status='awaiting_user'
             )",
            [ttl_seconds],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn cleanup_expired(&self, metadata_retention_days: u64) -> Result<()> {
        let connection = self.lock()?;
        let now = unix_now();
        connection.execute(
            "UPDATE operations SET status='expired', stage='expired', progress=0,
             error_code='result_expired', error_message='Operation result has expired',
             error_retryable=0, updated_at=?1, last_progress_at=?1
             WHERE status IN ('awaiting_user','completed')
               AND (
                 deadline_at < ?1 OR
                 NOT EXISTS (
                   SELECT 1 FROM operation_results r
                   WHERE r.operation_id=operations.operation_id AND r.expires_at >= ?1
                 )
               )",
            [now],
        )?;
        connection.execute("DELETE FROM operation_results WHERE expires_at < ?1", [now])?;
        connection.execute(
            "DELETE FROM operations WHERE updated_at < ?1",
            [now.saturating_sub(metadata_retention_days.min(30) as i64 * 24 * 60 * 60)],
        )?;
        connection.execute(
            "UPDATE approvals SET status='expired'
             WHERE status IN ('pending','recorded') AND expires_at < ?1",
            [now],
        )?;
        Ok(())
    }

    pub fn delete_user_data(&self) -> Result<()> {
        if self.count_active_operations()? > 0 {
            bail!("active operations must finish or be cancelled before deleting agent data");
        }
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        transaction.execute("DELETE FROM operations", [])?;
        transaction.execute("DELETE FROM agent_sessions", [])?;
        transaction.execute("DELETE FROM knowledge_documents", [])?;
        transaction.commit()?;
        connection.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;")?;
        Ok(())
    }

    pub fn engine_architecture_summary(&self) -> Result<Option<(String, String)>> {
        let connection = self.lock()?;
        connection
            .query_row(
                "SELECT source_sha256, summary
                 FROM engine_architecture_summary WHERE singleton=1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .context("could not read Engine architecture summary")
    }

    pub fn save_engine_architecture_summary(
        &self,
        source_sha256: &str,
        summary: &str,
    ) -> Result<()> {
        self.ensure_capacity(summary.len().saturating_mul(3).saturating_add(4096) as u64)?;
        let connection = self.lock()?;
        connection.execute(
            "INSERT INTO engine_architecture_summary(singleton, source_sha256, summary, analyzed_at)
             VALUES (1, ?1, ?2, ?3)
             ON CONFLICT(singleton) DO UPDATE SET
               source_sha256=excluded.source_sha256,
               summary=excluded.summary,
               analyzed_at=excluded.analyzed_at",
            params![source_sha256, summary, unix_now()],
        )?;
        Ok(())
    }

    pub fn index_knowledge(
        &self,
        path: &str,
        source_kind: &str,
        title: &str,
        body: &str,
        engine_revision: Option<&str>,
    ) -> Result<()> {
        self.ensure_capacity(body.len().saturating_mul(3).saturating_add(4096) as u64)?;
        let digest = crate::utils::sha256_hex(body.as_bytes());
        let id = crate::utils::sha256_hex(format!("{path}:{digest}").as_bytes());
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        let previous_hash: Option<String> = transaction
            .query_row(
                "SELECT source_sha256 FROM knowledge_documents WHERE canonical_path=?1
                 ORDER BY indexed_at DESC LIMIT 1",
                [path],
                |row| row.get(0),
            )
            .optional()?;
        if previous_hash
            .as_deref()
            .is_some_and(|previous| previous != digest)
        {
            transaction.execute(
                "DELETE FROM knowledge_documents WHERE canonical_path=?1",
                [path],
            )?;
        }
        transaction.execute(
            "INSERT INTO knowledge_documents(
              document_id, canonical_path, source_kind, source_sha256, engine_revision,
              title, body, indexed_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(canonical_path, source_sha256) DO UPDATE SET
               title=excluded.title, body=excluded.body,
               engine_revision=excluded.engine_revision, indexed_at=excluded.indexed_at",
            params![
                id,
                path,
                source_kind,
                digest,
                engine_revision,
                title,
                body,
                unix_now()
            ],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn prune_knowledge_paths(&self, canonical_paths: &[String]) -> Result<()> {
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        transaction.execute(
            "CREATE TEMP TABLE IF NOT EXISTS indexed_paths(path TEXT PRIMARY KEY)",
            [],
        )?;
        transaction.execute("DELETE FROM indexed_paths", [])?;
        {
            let mut statement =
                transaction.prepare("INSERT INTO indexed_paths(path) VALUES (?1)")?;
            for path in canonical_paths {
                statement.execute([path])?;
            }
        }
        transaction.execute(
            "DELETE FROM knowledge_documents
             WHERE canonical_path NOT IN (SELECT path FROM indexed_paths)",
            [],
        )?;
        transaction.execute("DROP TABLE indexed_paths", [])?;
        transaction.commit()?;
        Ok(())
    }

    pub fn indexed_engine_revision(&self) -> Result<Option<String>> {
        let connection = self.lock()?;
        let revision = connection
            .query_row(
                "SELECT CASE WHEN COUNT(DISTINCT engine_revision)=1
                             THEN MIN(engine_revision)
                        END
                 FROM knowledge_documents WHERE engine_revision IS NOT NULL",
                [],
                |row| row.get(0),
            )
            .context("could not read indexed Engine source revision")?;
        Ok(revision)
    }

    #[cfg(test)]
    pub fn search_knowledge(
        &self,
        query: &str,
        limit: usize,
        max_bytes: usize,
    ) -> Result<Vec<String>> {
        self.search_knowledge_filtered(query, limit, max_bytes, None, false)
    }

    pub fn search_knowledge_at_engine_revision(
        &self,
        query: &str,
        limit: usize,
        max_bytes: usize,
        engine_revision: Option<&str>,
    ) -> Result<Vec<String>> {
        self.search_knowledge_filtered(query, limit, max_bytes, engine_revision, true)
    }

    fn search_knowledge_filtered(
        &self,
        query: &str,
        limit: usize,
        max_bytes: usize,
        engine_revision: Option<&str>,
        filter_stale_engine: bool,
    ) -> Result<Vec<String>> {
        let terms: Vec<String> = query
            .split(|c: char| !c.is_alphanumeric() && c != '_')
            .filter(|term| term.chars().count() > 1)
            .take(12)
            .map(|term| format!("\"{}\"", term.replace('"', "\"\"")))
            .collect();
        if terms.is_empty() {
            return Ok(Vec::new());
        }
        let expression = terms.join(" OR ");
        let connection = self.lock()?;
        let sql = if filter_stale_engine {
            "SELECT d.title, snippet(knowledge_fts, 1, '', '', ' … ', 24)
             FROM knowledge_fts
             JOIN knowledge_documents d ON d.rowid=knowledge_fts.rowid
             WHERE knowledge_fts MATCH ?1
               AND (d.engine_revision IS NULL
                    OR (?3 IS NOT NULL AND d.engine_revision=?3))
             ORDER BY CASE
                WHEN d.canonical_path LIKE 'bin/agent/library/talib/%' THEN 0
                ELSE 1
             END, bm25(knowledge_fts)
             LIMIT ?2"
        } else {
            "SELECT d.title, snippet(knowledge_fts, 1, '', '', ' … ', 24)
             FROM knowledge_fts
             JOIN knowledge_documents d ON d.rowid=knowledge_fts.rowid
             WHERE knowledge_fts MATCH ?1
             ORDER BY CASE
                WHEN d.canonical_path LIKE 'bin/agent/library/talib/%' THEN 0
                ELSE 1
             END, bm25(knowledge_fts)
             LIMIT ?2"
        };
        let mut statement = connection.prepare(sql)?;
        let mut rows = if filter_stale_engine {
            statement.query(params![expression, limit as i64, engine_revision])?
        } else {
            statement.query(params![expression, limit as i64])?
        };
        let mut fragments = Vec::new();
        let mut bytes = 0usize;
        while let Some(row) = rows.next()? {
            let title: String = row.get(0)?;
            let excerpt: String = row.get(1)?;
            let fragment = format!("{title}\n{excerpt}");
            let fragment = truncate_utf8(&fragment, max_bytes);
            if bytes.saturating_add(fragment.len()) > max_bytes.saturating_mul(limit) {
                break;
            }
            bytes += fragment.len();
            fragments.push(fragment);
        }
        Ok(fragments)
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>> {
        self.connection
            .lock()
            .map_err(|_| anyhow::anyhow!("database mutex poisoned"))
    }

    fn ensure_capacity(&self, additional_bytes: u64) -> Result<()> {
        let database_bytes = [
            self.path.as_ref().clone(),
            PathBuf::from(format!("{}-wal", self.path.display())),
            PathBuf::from(format!("{}-shm", self.path.display())),
        ]
        .iter()
        .filter_map(|path| fs::metadata(path).ok())
        .map(|metadata| metadata.len())
        .sum::<u64>();
        if database_bytes.saturating_add(additional_bytes) > self.max_bytes {
            bail!("knowledge database would exceed its configured size limit");
        }
        Ok(())
    }
}

fn migrate(connection: Connection, path: &Path) -> Result<()> {
    let version: u32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version > 6 {
        bail!("database schema version {version} is newer than this binary; refusing downgrade");
    }
    let backup_path = if version > 0 && version < 6 {
        Some(backup_path(path))
    } else {
        None
    };
    if let Some(backup_path) = &backup_path {
        create_private_file(backup_path)?;
        let mut backup_db = Connection::open(backup_path)?;
        set_private_permissions(backup_path)?;
        {
            let backup = Backup::new(&connection, &mut backup_db)?;
            backup.run_to_completion(100, Duration::from_millis(10), None)?;
        }
    }
    if version == 0 {
        connection.execute_batch(INITIAL_MIGRATION)?;
    }
    let version: u32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version == 1 {
        connection.execute_batch(STATE_MIGRATION)?;
    }
    let version: u32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version == 2 {
        connection.execute_batch(CONSENT_REMOVAL_MIGRATION)?;
    }
    let version: u32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version == 3 {
        connection.execute_batch(SESSION_MIGRATION)?;
    }
    let version: u32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version == 4 {
        connection.execute_batch(SESSION_TRANSCRIPTS_MIGRATION)?;
    }
    let version: u32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version == 5 {
        connection.execute_batch(ENGINE_ARCHITECTURE_MIGRATION)?;
    }
    if let Some(backup_path) = backup_path {
        drop(connection);
        fs::remove_file(backup_path)?;
    }
    Ok(())
}

fn prune_sessions(connection: &rusqlite::Connection) -> Result<()> {
    connection.execute(
        "DELETE FROM operations
         WHERE session_id IN (
           SELECT session_id FROM agent_sessions
           ORDER BY session_order DESC LIMIT -1 OFFSET ?1
         )",
        [MAX_SESSIONS],
    )?;
    connection.execute(
        "DELETE FROM agent_sessions
         WHERE session_order NOT IN (
           SELECT session_order FROM agent_sessions
           ORDER BY session_order DESC LIMIT ?1
         )",
        [MAX_SESSIONS],
    )?;
    Ok(())
}

fn append_chat_message(
    connection: &Connection,
    session_id: &str,
    message_id: &str,
    role: &str,
    text: &str,
) -> Result<bool> {
    append_chat_message_with_metadata(connection, session_id, message_id, role, text, &Value::Null)
}

fn append_chat_message_with_metadata(
    connection: &Connection,
    session_id: &str,
    message_id: &str,
    role: &str,
    text: &str,
    metadata: &Value,
) -> Result<bool> {
    let transcript_json: Option<String> = connection
        .query_row(
            "SELECT transcript_json FROM agent_sessions
             WHERE session_id=?1 AND closed_at IS NULL",
            [session_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(transcript_json) = transcript_json else {
        return Ok(false);
    };
    let mut transcript: Vec<Value> = serde_json::from_str(&transcript_json)?;
    let mut message = json!({
        "id": message_id,
        "role": role,
        "text": text,
    });
    if let (Some(message), Some(metadata)) = (message.as_object_mut(), metadata.as_object()) {
        for (key, value) in metadata {
            message.insert(key.clone(), value.clone());
        }
    }
    transcript.push(message);
    let changed = connection.execute(
        "UPDATE agent_sessions SET transcript_json=?2, updated_at=?3
         WHERE session_id=?1 AND closed_at IS NULL",
        params![session_id, serde_json::to_string(&transcript)?, unix_now()],
    )?;
    Ok(changed != 0)
}

fn set_proposal_state(
    connection: &Connection,
    session_id: &str,
    operation_id: &str,
    state: &str,
) -> Result<bool> {
    let transcript_json: Option<String> = connection
        .query_row(
            "SELECT transcript_json FROM agent_sessions
             WHERE session_id=?1 AND closed_at IS NULL",
            [session_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(transcript_json) = transcript_json else {
        return Ok(false);
    };
    let mut transcript: Vec<Value> = serde_json::from_str(&transcript_json)?;
    let message_id = format!("{operation_id}-assistant");
    let Some(message) = transcript.iter_mut().find(|message| {
        message.get("id").and_then(Value::as_str) == Some(message_id.as_str())
            && message.get("proposal").is_some()
    }) else {
        return Ok(false);
    };
    message["proposal_state"] = Value::String(state.to_owned());
    let changed = connection.execute(
        "UPDATE agent_sessions SET transcript_json=?2, updated_at=?3
         WHERE session_id=?1 AND closed_at IS NULL",
        params![session_id, serde_json::to_string(&transcript)?, unix_now()],
    )?;
    Ok(changed != 0)
}

fn backup_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(format!(".migration-backup-{}", uuid::Uuid::new_v4()));
    PathBuf::from(name)
}

fn set_private_permissions(path: &Path) -> Result<()> {
    if !path.exists() {
        OpenOptions::new().write(true).create_new(true).open(path)?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

fn create_private_file(path: &Path) -> Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)?;
    Ok(())
}

fn read_operation(
    connection: &Connection,
    session_id: &str,
    operation_id: &str,
) -> Result<Option<OperationRow>> {
    let row = connection
        .query_row(
            "SELECT operation_id, session_id, request_id, request_sha256,
                protocol_version, status, stage, progress, deadline_at,
                error_code, error_message, error_retryable
         FROM operations WHERE operation_id=?1 AND session_id=?2",
            params![operation_id, session_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, u8>(7)?,
                    row.get::<_, i64>(8)?,
                    row.get::<_, Option<String>>(9)?,
                    row.get::<_, Option<String>>(10)?,
                    row.get::<_, bool>(11)?,
                ))
            },
        )
        .optional()?;
    let Some((
        id,
        session,
        request,
        hash,
        version,
        status,
        stage,
        progress,
        deadline,
        code,
        message,
        retryable,
    )) = row
    else {
        return Ok(None);
    };
    Ok(Some(load_operation_by_id(
        connection, &id, &session, &request, &hash, &version, &status, &stage, progress, deadline,
        code, message, retryable,
    )?))
}

#[allow(clippy::too_many_arguments)]
fn load_operation_by_id(
    connection: &Connection,
    operation_id: &str,
    session_id: &str,
    request_id: &str,
    request_sha256: &str,
    protocol_version: &str,
    status: &str,
    stage: &str,
    progress: u8,
    deadline_at: i64,
    error_code: Option<String>,
    error_message: Option<String>,
    error_retryable: bool,
) -> Result<OperationRow> {
    let result_json: Option<String> = connection
        .query_row(
            "SELECT result_json FROM operation_results
         WHERE operation_id=?1 AND expires_at >= ?2",
            params![operation_id, unix_now()],
            |row| row.get(0),
        )
        .optional()?;
    let result = result_json
        .map(|json| serde_json::from_str(&json))
        .transpose()?;
    let error = error_code
        .zip(error_message)
        .map(|(code, message)| OperationErrorRow {
            retryable: error_retryable,
            code,
            message,
        });
    Ok(OperationRow {
        operation_id: operation_id.to_owned(),
        session_id: session_id.to_owned(),
        request_id: request_id.to_owned(),
        request_sha256: request_sha256.to_owned(),
        protocol_version: protocol_version.to_owned(),
        status: status.to_owned(),
        stage: stage.to_owned(),
        progress,
        deadline_at,
        result,
        error,
    })
}

fn truncate_utf8(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_owned();
    }
    let mut end = max_bytes.min(value.len());
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn remove_database_files(path: &Path) {
        let _ = fs::remove_file(path);
        let _ = fs::remove_file(PathBuf::from(format!("{}-wal", path.display())));
        let _ = fs::remove_file(PathBuf::from(format!("{}-shm", path.display())));
    }

    #[test]
    fn new_store_applies_migrations_without_a_consent_table() {
        let temp =
            std::env::temp_dir().join(format!("agent-test-{}.sqlite3", uuid::Uuid::new_v4()));
        let store = Store::open(&temp, 4_194_304, 64 * 1024 * 1024).unwrap();
        let conn = store.lock().unwrap();
        let version: u32 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, 6);
        let consent_tables: usize = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='remote_consents'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(consent_tables, 0);
        let session_tables: usize = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='agent_sessions'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(session_tables, 1);
        let architecture_tables: usize = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master
                 WHERE type='table' AND name='engine_architecture_summary'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(architecture_tables, 1);
        drop(conn);
        drop(store);
        remove_database_files(&temp);
    }

    #[test]
    fn version_two_database_migrates_and_drops_the_old_consent_table() {
        let temp =
            std::env::temp_dir().join(format!("agent-migration-{}.sqlite3", uuid::Uuid::new_v4()));
        let connection = Connection::open(&temp).unwrap();
        connection.execute_batch(INITIAL_MIGRATION).unwrap();
        connection.execute_batch(STATE_MIGRATION).unwrap();
        drop(connection);

        let store = Store::open(&temp, 4_194_304, 64 * 1024 * 1024).unwrap();
        let connection = store.lock().unwrap();
        let version: u32 = connection
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        let consent_tables: usize = connection
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='remote_consents'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(version, 6);
        assert_eq!(consent_tables, 0);
        drop(connection);
        drop(store);
        remove_database_files(&temp);
    }

    #[test]
    fn engine_architecture_summary_is_replaced_by_a_new_source_hash() {
        let temp = std::env::temp_dir().join(format!(
            "agent-architecture-{}.sqlite3",
            uuid::Uuid::new_v4()
        ));
        let store = Store::open(&temp, 4_194_304, 64 * 1024 * 1024).unwrap();
        let first_hash = "a".repeat(64);
        let second_hash = "b".repeat(64);
        store
            .save_engine_architecture_summary(&first_hash, "First architecture summary.")
            .unwrap();
        assert_eq!(
            store.engine_architecture_summary().unwrap(),
            Some((first_hash, "First architecture summary.".to_owned()))
        );
        store
            .save_engine_architecture_summary(&second_hash, "Updated architecture summary.")
            .unwrap();
        assert_eq!(
            store.engine_architecture_summary().unwrap(),
            Some((second_hash, "Updated architecture summary.".to_owned()))
        );
        drop(store);
        remove_database_files(&temp);
    }

    #[test]
    fn session_retention_keeps_only_the_latest_hundred_and_removes_old_operations() {
        let temp =
            std::env::temp_dir().join(format!("agent-sessions-{}.sqlite3", uuid::Uuid::new_v4()));
        let store = Store::open(&temp, 4_194_304, 64 * 1024 * 1024).unwrap();
        let old_session = uuid::Uuid::new_v4().to_string();
        store.create_session(&old_session).unwrap();
        store
            .create_operation(
                &uuid::Uuid::new_v4().to_string(),
                &old_session,
                &uuid::Uuid::new_v4().to_string(),
                &"c".repeat(64),
                unix_now() + 60,
                "development",
                "openrouter",
                "test-model",
                "openrouter.chat-completions.v1",
                "workspace.v1",
                "",
            )
            .unwrap();

        for _ in 0..100 {
            store
                .create_session(&uuid::Uuid::new_v4().to_string())
                .unwrap();
        }

        let connection = store.lock().unwrap();
        let session_count: i64 = connection
            .query_row("SELECT count(*) FROM agent_sessions", [], |row| row.get(0))
            .unwrap();
        let old_session_exists: bool = connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM agent_sessions WHERE session_id=?1)",
                [&old_session],
                |row| row.get(0),
            )
            .unwrap();
        let old_operation_count: i64 = connection
            .query_row(
                "SELECT count(*) FROM operations WHERE session_id=?1",
                [&old_session],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(session_count, MAX_SESSIONS);
        assert!(!old_session_exists);
        assert_eq!(old_operation_count, 0);
        drop(connection);
        drop(store);
        remove_database_files(&temp);
    }

    #[test]
    fn closing_a_session_persists_its_transcript_and_prevents_reuse() {
        let temp =
            std::env::temp_dir().join(format!("agent-transcript-{}.sqlite3", uuid::Uuid::new_v4()));
        let store = Store::open(&temp, 4_194_304, 64 * 1024 * 1024).unwrap();
        let previous_session_id = uuid::Uuid::new_v4().to_string();
        let new_session_id = uuid::Uuid::new_v4().to_string();
        store.create_session(&previous_session_id).unwrap();
        store
            .append_chat_message(&previous_session_id, "message-1", "user", "Hola")
            .unwrap();
        store.create_session(&new_session_id).unwrap();

        let connection = store.lock().unwrap();
        let (stored_transcript, closed_at): (String, Option<i64>) = connection
            .query_row(
                "SELECT transcript_json, closed_at FROM agent_sessions WHERE session_id=?1",
                [&previous_session_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&stored_transcript).unwrap(),
            serde_json::json!([{"id":"message-1","role":"user","text":"Hola"}])
        );
        assert!(closed_at.is_some());
        drop(connection);
        assert_eq!(
            store
                .persisted_sessions()
                .unwrap()
                .into_iter()
                .map(|session| session.session_id)
                .collect::<Vec<_>>(),
            vec![previous_session_id.clone(), new_session_id.clone()]
        );
        assert_eq!(
            store
                .session_transcript_tail(&previous_session_id, 16, 4096)
                .unwrap()
                .unwrap(),
            vec![serde_json::json!({
                "id": "message-1",
                "role": "user",
                "text": "Hola"
            })]
        );
        assert!(!store.touch_session(&previous_session_id).unwrap());
        assert!(store.touch_session(&new_session_id).unwrap());
        store
            .append_chat_message(&new_session_id, "message-2", "assistant", "abcdefghijk")
            .unwrap();
        assert_eq!(
            store
                .session_transcript_tail(&new_session_id, 1, 5)
                .unwrap()
                .unwrap(),
            vec![serde_json::json!({
                "id": "message-2",
                "role": "assistant",
                "text": "ghijk"
            })]
        );

        drop(store);
        remove_database_files(&temp);
    }

    #[test]
    fn accepted_operations_and_results_build_the_session_transcript_in_agent() {
        let temp =
            std::env::temp_dir().join(format!("agent-chat-{}.sqlite3", uuid::Uuid::new_v4()));
        let store = Store::open(&temp, 4_194_304, 64 * 1024 * 1024).unwrap();
        let session_id = uuid::Uuid::new_v4().to_string();
        let operation_id = uuid::Uuid::new_v4().to_string();
        let request_id = uuid::Uuid::new_v4().to_string();
        store.create_session(&session_id).unwrap();
        store
            .create_operation(
                &operation_id,
                &session_id,
                &request_id,
                &"d".repeat(64),
                unix_now() + 60,
                "development",
                "openrouter",
                "test-model",
                "openrouter.chat-completions.v1",
                "workspace.v1",
                "Explícame el indicador.",
            )
            .unwrap();
        store
            .finish(
                &operation_id,
                "completed",
                "completed",
                Some(&serde_json::json!({"message": "Calcula un valor por vela."})),
                None,
                600,
            )
            .unwrap();

        let (current_id, transcript) = store.current_session_transcript().unwrap().unwrap();
        assert_eq!(current_id, session_id);
        assert_eq!(
            Value::Array(transcript),
            serde_json::json!([
                {
                    "id": request_id,
                    "role": "user",
                    "text": "Explícame el indicador."
                },
                {
                    "id": format!("{operation_id}-assistant"),
                    "role": "assistant",
                    "text": "Calcula un valor por vela."
                }
            ])
        );

        drop(store);
        remove_database_files(&temp);
    }

    #[test]
    fn accumulation_context_is_session_persisted_but_not_returned_in_operation_results() {
        let temp = std::env::temp_dir().join(format!(
            "agent-accumulation-{}.sqlite3",
            uuid::Uuid::new_v4()
        ));
        let store = Store::open(&temp, 4_194_304, 64 * 1024 * 1024).unwrap();
        let session_id = uuid::Uuid::new_v4().to_string();
        let operation_id = uuid::Uuid::new_v4().to_string();
        store.create_session(&session_id).unwrap();
        store
            .create_operation(
                &operation_id,
                &session_id,
                &uuid::Uuid::new_v4().to_string(),
                &"c".repeat(64),
                unix_now() + 120,
                "development",
                "openrouter",
                "test-model",
                "openrouter.chat-completions.v1",
                "workspace.v1",
                "Añade un ADX.",
            )
            .unwrap();
        let pending = json!({
            "request": "Añade un ADX.",
            "revision_candidate": "previous source",
            "locale": "es",
            "target_file": "indicators.ts",
        });
        store
            .finish(
                &operation_id,
                "completed",
                "completed",
                Some(&json!({
                    "kind": "message",
                    "message": "¿Conservo la propuesta anterior?",
                    "ui_preset": "yes_no",
                    "target_file": "indicators.ts",
                    "pending_accumulation": pending,
                })),
                None,
                600,
            )
            .unwrap();

        let operation = store
            .get_operation(&session_id, &operation_id)
            .unwrap()
            .unwrap();
        let public_result = operation.result.unwrap();
        assert_eq!(public_result["ui_preset"], "yes_no");
        assert!(public_result.get("pending_accumulation").is_none());

        let (_, transcript) = store.current_session_transcript().unwrap().unwrap();
        let question = transcript.last().unwrap();
        assert_eq!(question["ui_preset"], "yes_no");
        assert_eq!(question["pending_accumulation"], pending);

        drop(store);
        remove_database_files(&temp);
    }

    #[test]
    fn proposal_code_and_approval_state_survive_in_the_session_transcript() {
        let temp = std::env::temp_dir().join(format!(
            "agent-proposal-chat-{}.sqlite3",
            uuid::Uuid::new_v4()
        ));
        let store = Store::open(&temp, 4_194_304, 64 * 1024 * 1024).unwrap();
        let session_id = uuid::Uuid::new_v4().to_string();
        let operation_id = uuid::Uuid::new_v4().to_string();
        store.create_session(&session_id).unwrap();
        store
            .create_operation(
                &operation_id,
                &session_id,
                &uuid::Uuid::new_v4().to_string(),
                &"e".repeat(64),
                unix_now() + 120,
                "development",
                "openrouter",
                "test-model",
                "openrouter.chat-completions.v1",
                "workspace.v1",
                "Crea un indicador.",
            )
            .unwrap();
        let proposal = json!({
            "proposal_id": "proposal-id",
            "proposal_sha256": "f".repeat(64),
            "base_revision": "b".repeat(64),
            "summary": "New indicator",
            "diff": "diff",
            "files": [],
        });
        store
            .finish(
                &operation_id,
                "awaiting_user",
                "awaiting_user",
                Some(&json!({
                    "kind": "proposal",
                    "message": "Proposal ready.",
                    "proposal": proposal,
                    "generated_code": "export function createIndicators() {}",
                    "base_content": "export function createIndicators() { return []; }",
                    "request_text": "Crea un indicador.",
                })),
                None,
                600,
            )
            .unwrap();

        let (_, transcript) = store.current_session_transcript().unwrap().unwrap();
        let proposal_message = &transcript[1];
        assert_eq!(
            proposal_message["generated_code"],
            "export function createIndicators() {}"
        );
        assert_eq!(
            proposal_message["base_content"],
            "export function createIndicators() { return []; }"
        );
        assert_eq!(proposal_message["proposal_state"], "pending");
        assert_eq!(proposal_message["proposal"], proposal);
        assert_eq!(proposal_message["operation_id"], operation_id);
        assert_eq!(proposal_message["request_text"], "Crea un indicador.");

        assert!(
            store
                .record_approval(
                    &session_id,
                    &operation_id,
                    "approve",
                    "backtest.activate",
                    "proposal-id",
                    &"f".repeat(64),
                    &"b".repeat(64),
                    600,
                )
                .unwrap()
        );
        let (_, transcript) = store.current_session_transcript().unwrap().unwrap();
        assert_eq!(transcript[1]["proposal_state"], "approved");

        drop(store);
        remove_database_files(&temp);
    }

    #[test]
    fn pending_proposal_can_be_cancelled_once_and_clears_its_result() {
        let temp =
            std::env::temp_dir().join(format!("agent-cancel-{}.sqlite3", uuid::Uuid::new_v4()));
        let store = Store::open(&temp, 4_194_304, 64 * 1024 * 1024).unwrap();
        let session_id = uuid::Uuid::new_v4().to_string();
        let operation_id = uuid::Uuid::new_v4().to_string();
        store
            .create_operation(
                &operation_id,
                &session_id,
                &uuid::Uuid::new_v4().to_string(),
                &"a".repeat(64),
                unix_now() + 120,
                "development",
                "openrouter",
                "test-model",
                "openrouter.chat-completions.v1",
                "workspace.v1",
                "",
            )
            .unwrap();
        store
            .finish(
                &operation_id,
                "awaiting_user",
                "awaiting_user",
                Some(&serde_json::json!({"kind": "proposal"})),
                None,
                600,
            )
            .unwrap();

        let (cancelled, changed) = store.cancel(&session_id, &operation_id).unwrap().unwrap();
        assert!(changed);
        assert_eq!(cancelled.status, "cancelled");
        assert!(cancelled.result.is_none());

        let (already_cancelled, changed) =
            store.cancel(&session_id, &operation_id).unwrap().unwrap();
        assert!(!changed);
        assert_eq!(already_cancelled.status, "cancelled");
        drop(store);
        remove_database_files(&temp);
    }

    #[test]
    fn proposal_expiration_uses_review_ttl_not_operation_timeout() {
        let temp = std::env::temp_dir().join(format!("agent-ttl-{}.sqlite3", uuid::Uuid::new_v4()));
        let store = Store::open(&temp, 4_194_304, 64 * 1024 * 1024).unwrap();
        let session_id = uuid::Uuid::new_v4().to_string();
        let operation_id = uuid::Uuid::new_v4().to_string();
        store
            .create_operation(
                &operation_id,
                &session_id,
                &uuid::Uuid::new_v4().to_string(),
                &"b".repeat(64),
                unix_now() + 30,
                "development",
                "openrouter",
                "test-model",
                "openrouter.chat-completions.v1",
                "workspace.v1",
                "",
            )
            .unwrap();
        store
            .finish(
                &operation_id,
                "awaiting_user",
                "awaiting_user",
                Some(&serde_json::json!({"kind": "proposal"})),
                None,
                86_400,
            )
            .unwrap();
        let operation = store
            .get_operation(&session_id, &operation_id)
            .unwrap()
            .unwrap();
        assert!(operation.deadline_at >= unix_now() + 86_390);
        drop(store);
        remove_database_files(&temp);
    }

    #[test]
    fn pending_proposals_survive_agent_restart_and_running_operations_fail() {
        let temp =
            std::env::temp_dir().join(format!("agent-restart-{}.sqlite3", uuid::Uuid::new_v4()));
        let store = Store::open(&temp, 4_194_304, 64 * 1024 * 1024).unwrap();
        let session_id = uuid::Uuid::new_v4().to_string();
        let proposal_operation_id = uuid::Uuid::new_v4().to_string();
        let running_operation_id = uuid::Uuid::new_v4().to_string();
        store.create_session(&session_id).unwrap();

        for operation_id in [&proposal_operation_id, &running_operation_id] {
            store
                .create_operation(
                    operation_id,
                    &session_id,
                    &uuid::Uuid::new_v4().to_string(),
                    &"c".repeat(64),
                    unix_now() + 600,
                    "development",
                    "openrouter",
                    "test-model",
                    "openrouter.chat-completions.v1",
                    "workspace.v1",
                    "",
                )
                .unwrap();
        }

        let proposal = json!({
            "proposal_id": uuid::Uuid::new_v4().to_string(),
            "proposal_sha256": "d".repeat(64),
            "base_revision": "e".repeat(64),
            "summary": "New indicator",
            "diff": "diff",
            "files": [],
        });
        store
            .finish(
                &proposal_operation_id,
                "awaiting_user",
                "awaiting_user",
                Some(&json!({
                    "kind": "proposal",
                    "message": "Proposal ready.",
                    "proposal": proposal,
                    "generated_code": "export function createIndicators() {}",
                    "base_content": "export function createIndicators() { return []; }",
                })),
                None,
                600,
            )
            .unwrap();
        store.mark_running(&running_operation_id).unwrap();

        store.extend_pending_proposal_ttl(86_400).unwrap();
        store.interrupted_operations().unwrap();
        store.cleanup_expired(30).unwrap();

        let pending = store
            .get_operation(&session_id, &proposal_operation_id)
            .unwrap()
            .unwrap();
        assert_eq!(pending.status, "awaiting_user");
        assert!(pending.result.is_some());
        assert!(pending.deadline_at >= unix_now() + 86_390);

        let interrupted = store
            .get_operation(&session_id, &running_operation_id)
            .unwrap()
            .unwrap();
        assert_eq!(interrupted.status, "failed");

        let (_, transcript) = store.current_session_transcript().unwrap().unwrap();
        let proposal_message = transcript
            .iter()
            .find(|message| message.get("proposal").is_some())
            .unwrap();
        assert_eq!(proposal_message["proposal_state"], "pending");

        drop(store);
        remove_database_files(&temp);
    }

    #[test]
    fn knowledge_search_excludes_engine_fragments_from_other_revisions() {
        let temp = std::env::temp_dir().join(format!(
            "agent-knowledge-revisions-{}.sqlite3",
            uuid::Uuid::new_v4()
        ));
        let store = Store::open(&temp, 4_194_304, 64 * 1024 * 1024).unwrap();
        store
            .index_knowledge(
                "bin/engine/src/stale.ts",
                "typescript",
                "stale engine source",
                "revisionmarker stalecontent",
                Some("old-revision"),
            )
            .unwrap();
        store
            .index_knowledge(
                "bin/engine/src/current.ts",
                "typescript",
                "current engine source",
                "revisionmarker currentcontent",
                Some("current-revision"),
            )
            .unwrap();
        store
            .index_knowledge(
                "bin/agent/reference.md",
                "specification",
                "local reference",
                "revisionmarker localcontent",
                None,
            )
            .unwrap();

        let current = store
            .search_knowledge_at_engine_revision(
                "revisionmarker",
                10,
                1024,
                Some("current-revision"),
            )
            .unwrap();
        let current = current.join("\n");
        assert!(current.contains("currentcontent"));
        assert!(current.contains("localcontent"));
        assert!(!current.contains("stalecontent"));

        let without_engine = store
            .search_knowledge_at_engine_revision("revisionmarker", 10, 1024, None)
            .unwrap()
            .join("\n");
        assert!(without_engine.contains("localcontent"));
        assert!(!without_engine.contains("currentcontent"));
        drop(store);
        remove_database_files(&temp);
    }

    #[test]
    fn indexed_engine_revision_requires_a_consistent_index() {
        let temp = std::env::temp_dir().join(format!(
            "agent-indexed-engine-revision-{}.sqlite3",
            uuid::Uuid::new_v4()
        ));
        let store = Store::open(&temp, 4_194_304, 64 * 1024 * 1024).unwrap();
        store
            .index_knowledge(
                "bin/engine/src/first.ts",
                "typescript",
                "first engine source",
                "first source body",
                Some("revision-one"),
            )
            .unwrap();
        assert_eq!(
            store.indexed_engine_revision().unwrap(),
            Some("revision-one".to_owned())
        );
        store
            .index_knowledge(
                "bin/engine/src/second.ts",
                "typescript",
                "second engine source",
                "second source body",
                Some("revision-two"),
            )
            .unwrap();
        assert_eq!(store.indexed_engine_revision().unwrap(), None);
        drop(store);
        remove_database_files(&temp);
    }
}
