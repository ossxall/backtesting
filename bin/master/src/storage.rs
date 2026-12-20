use std::collections::HashMap;

use anyhow::{Context, Result, ensure};
use redis::{Commands, Pipeline};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

const TRUNCATE_INDEXED_RECORDS_LUA: &str = r#"
local upper_bound = '(' .. ARGV[1]
local members = redis.call('ZRANGEBYSCORE', KEYS[1], upper_bound, '+inf')
for _, member in ipairs(members) do
  redis.call('HDEL', KEYS[2], member)
end
redis.call('ZREMRANGEBYSCORE', KEYS[1], upper_bound, '+inf')
return #members
"#;

const TRUNCATE_SNAPSHOTS_LUA: &str = r#"
local upper_bound = tonumber(ARGV[1])
local removed = 0
for _, field in ipairs(redis.call('HKEYS', KEYS[1])) do
  local index = tonumber(field)
  if index and index > upper_bound then
    removed = removed + redis.call('HDEL', KEYS[1], field)
  end
end
return removed
"#;

const TRUNCATE_PORTFOLIO_SNAPSHOTS_LUA: &str = r#"
local upper_bound = '(' .. ARGV[1]
local members = redis.call('ZRANGEBYSCORE', KEYS[1], upper_bound, '+inf')
for _, member in ipairs(members) do
  redis.call('HDEL', KEYS[2], member)
end
redis.call('ZREMRANGEBYSCORE', KEYS[1], upper_bound, '+inf')
return #members
"#;

#[derive(Clone, Debug)]
pub struct AppStateRecord {
    pub status: String,
    pub symbol: Option<String>,
    pub dataset_size: usize,
    pub cursor_index: Option<usize>,
    pub dataset_sha256: Option<String>,
    pub backtest_id: Option<String>,
    pub engine_state: Option<String>,
    pub finish_job: Option<String>,
    pub replay_job: Option<String>,
    pub revision_id: String,
}

impl Default for AppStateRecord {
    fn default() -> Self {
        Self {
            status: "idle".to_string(),
            symbol: None,
            dataset_size: 0,
            cursor_index: None,
            dataset_sha256: None,
            backtest_id: None,
            engine_state: None,
            finish_job: None,
            replay_job: None,
            revision_id: "builtin".to_string(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct OutboxRecord {
    pub id: i64,
    pub event_id: String,
    pub payload: Vec<u8>,
    pub published_at: Option<i64>,
    pub request_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CursorRequestRecord {
    pub operation: String,
    pub event_id: Option<String>,
    pub response_json: Option<String>,
    pub error_message: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct EngineFailureRecord {
    pub attempts: i64,
    pub last_error: String,
    pub failed_at: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct IndicatorRecord {
    pub name: String,
    pub timeframe: String,
    pub value: Option<f64>,
    pub completed_at_index: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct IndicatorMarkerRecord {
    pub id: String,
    pub name: String,
    pub timeframe: String,
    pub completed_at_index: usize,
    pub payload: Value,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SignalRecord {
    pub id: String,
    pub completed_at_index: usize,
    pub payload: Value,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ExecutionRecord {
    pub id: String,
    pub index: usize,
    pub order: usize,
    pub payload: Value,
}

pub struct RedisStore {
    pub connection: redis::Connection,
    prefix: String,
}

impl RedisStore {
    pub fn open(url: &str, prefix: String) -> Result<Self> {
        ensure!(
            !prefix.trim().is_empty(),
            "BACKTEST_REDIS_PREFIX must not be empty"
        );
        let client = redis::Client::open(url).context("invalid Redis URL")?;
        let mut connection = client
            .get_connection()
            .with_context(|| format!("connecting to Redis at {url}"))?;
        let _: String = redis::cmd("PING")
            .query(&mut connection)
            .context("checking Redis connection")?;
        let mut store = Self { connection, prefix };
        let state_key = store.key("app_state");
        let fields: usize = store.connection.hlen(&state_key)?;
        if fields == 0 {
            let mut pipe = redis::pipe();
            pipe.atomic();
            store.queue_app_state(&mut pipe, &AppStateRecord::default());
            pipe.query::<()>(&mut store.connection)?;
        }
        Ok(store)
    }

    pub fn key(&self, suffix: &str) -> String {
        format!("{}:{suffix}", self.prefix)
    }

    pub fn app_state(&mut self) -> Result<AppStateRecord> {
        let fields: HashMap<String, String> = self.connection.hgetall(self.key("app_state"))?;
        ensure!(!fields.is_empty(), "Redis app_state hash is missing");
        let optional = |name: &str| fields.get(name).filter(|value| !value.is_empty()).cloned();
        let number = |name: &str| -> Result<Option<usize>> {
            optional(name)
                .map(|value| {
                    value
                        .parse()
                        .with_context(|| format!("invalid {name} in Redis"))
                })
                .transpose()
        };
        Ok(AppStateRecord {
            status: fields
                .get("status")
                .context("Redis app_state status is missing")?
                .clone(),
            symbol: optional("symbol"),
            dataset_size: fields
                .get("dataset_size")
                .context("Redis app_state dataset_size is missing")?
                .parse()
                .context("invalid dataset_size in Redis")?,
            cursor_index: number("cursor_index")?,
            dataset_sha256: optional("dataset_sha256"),
            backtest_id: optional("backtest_id"),
            engine_state: optional("engine_state"),
            finish_job: optional("finish_job"),
            replay_job: optional("replay_job"),
            revision_id: optional("revision_id").unwrap_or_else(|| "builtin".to_string()),
        })
    }

    pub fn queue_app_state(&self, pipe: &mut Pipeline, state: &AppStateRecord) {
        pipe.cmd("HSET")
            .arg(self.key("app_state"))
            .arg("status")
            .arg(&state.status)
            .arg("symbol")
            .arg(state.symbol.as_deref().unwrap_or(""))
            .arg("dataset_size")
            .arg(state.dataset_size)
            .arg("cursor_index")
            .arg(
                state
                    .cursor_index
                    .map_or_else(String::new, |value| value.to_string()),
            )
            .arg("dataset_sha256")
            .arg(state.dataset_sha256.as_deref().unwrap_or(""))
            .arg("backtest_id")
            .arg(state.backtest_id.as_deref().unwrap_or(""))
            .arg("engine_state")
            .arg(state.engine_state.as_deref().unwrap_or(""))
            .arg("finish_job")
            .arg(state.finish_job.as_deref().unwrap_or(""))
            .arg("replay_job")
            .arg(state.replay_job.as_deref().unwrap_or(""))
            .arg("revision_id")
            .arg(&state.revision_id)
            .ignore();
    }

    pub fn reserve_outbox_id(&mut self) -> Result<i64> {
        self.connection
            .incr(self.key("outbox:sequence"), 1)
            .context("allocating cursor operation sequence in Redis")
    }

    pub fn queue_outbox(&self, pipe: &mut Pipeline, row: &OutboxRecord) -> Result<()> {
        let serialized = serde_json::to_string(row)?;
        pipe.cmd("HSET")
            .arg(self.key("outbox:entries"))
            .arg(row.id)
            .arg(serialized)
            .ignore();
        pipe.cmd("ZADD")
            .arg(self.key("outbox:ids"))
            .arg(row.id)
            .arg(row.id)
            .ignore();
        pipe.cmd("HSET")
            .arg(self.key("outbox:events"))
            .arg(&row.event_id)
            .arg(row.id)
            .ignore();
        Ok(())
    }

    pub fn outbox(&mut self, id: i64) -> Result<Option<OutboxRecord>> {
        self.connection
            .hget::<_, _, Option<String>>(self.key("outbox:entries"), id)?
            .map(|row| serde_json::from_str(&row).context("invalid cursor outbox record in Redis"))
            .transpose()
    }

    pub fn outbox_by_event(&mut self, event_id: &str) -> Result<Option<OutboxRecord>> {
        let id: Option<i64> = self.connection.hget(self.key("outbox:events"), event_id)?;
        id.map(|id| self.outbox(id))
            .transpose()
            .map(Option::flatten)
    }

    pub fn first_outbox(&mut self) -> Result<Option<OutboxRecord>> {
        let ids: Vec<i64> = self.connection.zrange(self.key("outbox:ids"), 0, 0)?;
        ids.first()
            .copied()
            .map(|id| self.outbox(id))
            .transpose()
            .map(Option::flatten)
    }

    pub fn all_outbox(&mut self) -> Result<Vec<OutboxRecord>> {
        let ids: Vec<i64> = self.connection.zrange(self.key("outbox:ids"), 0, -1)?;
        ids.into_iter()
            .map(|id| {
                self.outbox(id)?
                    .context("cursor outbox index points to a missing Redis record")
            })
            .collect::<Result<Vec<_>>>()
    }

    pub fn has_pending_outbox(&mut self) -> Result<bool> {
        self.connection
            .zcard(self.key("outbox:ids"))
            .map(|count: usize| count > 0)
            .context("checking Redis cursor outbox")
    }

    pub fn queue_delete_outbox(&self, pipe: &mut Pipeline, row: &OutboxRecord) {
        pipe.cmd("ZREM")
            .arg(self.key("outbox:ids"))
            .arg(row.id)
            .ignore();
        pipe.cmd("HDEL")
            .arg(self.key("outbox:entries"))
            .arg(row.id)
            .ignore();
        pipe.cmd("HDEL")
            .arg(self.key("outbox:events"))
            .arg(&row.event_id)
            .ignore();
    }

    pub fn cursor_request(&mut self, request_id: Uuid) -> Result<Option<CursorRequestRecord>> {
        self.connection
            .hget::<_, _, Option<String>>(self.key("cursor_requests"), request_id.to_string())?
            .map(|request| {
                serde_json::from_str(&request).context("invalid cursor request record in Redis")
            })
            .transpose()
    }

    pub fn queue_cursor_request(
        &self,
        pipe: &mut Pipeline,
        request_id: Uuid,
        request: &CursorRequestRecord,
    ) -> Result<()> {
        pipe.cmd("HSET")
            .arg(self.key("cursor_requests"))
            .arg(request_id.to_string())
            .arg(serde_json::to_string(request)?)
            .ignore();
        Ok(())
    }

    pub fn finish_request(&mut self, request_id: Uuid) -> Result<Option<String>> {
        self.connection
            .hget::<_, _, Option<String>>(self.key("finish_requests"), request_id.to_string())
            .context("reading Finish idempotency record from Redis")
    }

    pub fn queue_finish_request(&self, pipe: &mut Pipeline, request_id: Uuid, progress: &str) {
        pipe.cmd("HSET")
            .arg(self.key("finish_requests"))
            .arg(request_id.to_string())
            .arg(progress)
            .ignore();
    }

    pub fn request_for_event(&mut self, event_id: &str) -> Result<Option<Uuid>> {
        let requests: HashMap<String, String> =
            self.connection.hgetall(self.key("cursor_requests"))?;
        for (request_id, serialized) in requests {
            let request: CursorRequestRecord = serde_json::from_str(&serialized)
                .context("invalid cursor request record in Redis")?;
            if request.event_id.as_deref() == Some(event_id) && request.response_json.is_none() {
                return Uuid::parse_str(&request_id)
                    .map(Some)
                    .context("cursor request contains an invalid request_id");
            }
        }
        Ok(None)
    }

    pub fn engine_snapshot(&mut self, backtest_id: Uuid, index: usize) -> Result<Option<Value>> {
        let index = i64::try_from(index)?;
        let serialized: Option<String> = self
            .connection
            .hget(self.key(&format!("engine_snapshots:{backtest_id}")), index)?;
        serialized
            .map(|value| serde_json::from_str(&value).context("invalid persisted engine snapshot"))
            .transpose()
    }

    pub fn portfolio_snapshot_at_or_before(
        &mut self,
        backtest_id: Uuid,
        index: usize,
    ) -> Result<Option<(i64, Value)>> {
        let index_key = self.key(&format!("portfolio_snapshots:{backtest_id}"));
        let checkpoints: Vec<String> = redis::cmd("ZREVRANGEBYSCORE")
            .arg(&index_key)
            .arg(i64::try_from(index)?)
            .arg("-inf")
            .arg("LIMIT")
            .arg(0)
            .arg(1)
            .query(&mut self.connection)?;
        let Some(checkpoint) = checkpoints.first() else {
            return Ok(None);
        };
        let checkpoint_index = checkpoint
            .parse::<i64>()
            .context("portfolio snapshot index is invalid")?;
        let serialized: Option<String> = self.connection.hget(
            self.key(&format!("portfolio_snapshots:data:{backtest_id}")),
            checkpoint,
        )?;
        let portfolio = serialized
            .context("portfolio snapshot index points to a missing Redis value")
            .and_then(|value| {
                serde_json::from_str(&value).context("invalid persisted portfolio snapshot")
            })?;
        Ok(Some((checkpoint_index, portfolio)))
    }

    pub fn queue_engine_snapshot(
        &self,
        pipe: &mut Pipeline,
        backtest_id: Uuid,
        index: i64,
        state: &Value,
    ) -> Result<()> {
        pipe.cmd("HSET")
            .arg(self.key(&format!("engine_snapshots:{backtest_id}")))
            .arg(index)
            .arg(serde_json::to_string(state)?)
            .ignore();
        Ok(())
    }

    pub fn queue_portfolio_snapshot(
        &self,
        pipe: &mut Pipeline,
        backtest_id: Uuid,
        index: i64,
        portfolio: &Value,
    ) -> Result<()> {
        let index_key = self.key(&format!("portfolio_snapshots:{backtest_id}"));
        let data_key = self.key(&format!("portfolio_snapshots:data:{backtest_id}"));
        pipe.cmd("ZADD")
            .arg(index_key)
            .arg(index)
            .arg(index)
            .ignore();
        pipe.cmd("HSET")
            .arg(data_key)
            .arg(index)
            .arg(serde_json::to_string(portfolio)?)
            .ignore();
        Ok(())
    }

    /// Removes cursor-derived records and snapshots beyond the active cursor.
    /// The caller includes this in the same Redis transaction as the cursor
    /// state update so readers never observe a partially rewound timeline.
    pub fn queue_truncate_backtest_after(
        &self,
        pipe: &mut Pipeline,
        backtest_id: Uuid,
        through_index: Option<usize>,
    ) -> Result<()> {
        let upper_bound = through_index.map(i64::try_from).transpose()?.unwrap_or(-1);
        for collection in [
            "indicator_values",
            "indicator_markers",
            "strategy_signals",
            "execution_intents",
        ] {
            pipe.cmd("EVAL")
                .arg(TRUNCATE_INDEXED_RECORDS_LUA)
                .arg(2)
                .arg(self.key(&format!("{collection}:{backtest_id}")))
                .arg(self.key(&format!("{collection}:data:{backtest_id}")))
                .arg(upper_bound)
                .ignore();
        }
        pipe.cmd("EVAL")
            .arg(TRUNCATE_SNAPSHOTS_LUA)
            .arg(1)
            .arg(self.key(&format!("engine_snapshots:{backtest_id}")))
            .arg(upper_bound)
            .ignore();
        pipe.cmd("EVAL")
            .arg(TRUNCATE_PORTFOLIO_SNAPSHOTS_LUA)
            .arg(2)
            .arg(self.key(&format!("portfolio_snapshots:{backtest_id}")))
            .arg(self.key(&format!("portfolio_snapshots:data:{backtest_id}")))
            .arg(upper_bound)
            .ignore();
        Ok(())
    }

    pub fn processed_event(&mut self, event_id: Uuid) -> Result<bool> {
        self.connection
            .hexists(self.key("processed_engine_events"), event_id.to_string())
            .context("checking processed engine event in Redis")
    }

    pub fn queue_processed_event(&self, pipe: &mut Pipeline, event_id: Uuid, op_seq: i64) {
        pipe.cmd("HSET")
            .arg(self.key("processed_engine_events"))
            .arg(event_id.to_string())
            .arg(op_seq)
            .ignore();
    }

    pub fn engine_failure(&mut self, op_seq: i64) -> Result<Option<EngineFailureRecord>> {
        self.connection
            .hget::<_, _, Option<String>>(self.key("engine_result_failures"), op_seq)?
            .map(|failure| {
                serde_json::from_str(&failure).context("invalid engine failure record in Redis")
            })
            .transpose()
    }

    pub fn queue_engine_failure(
        &self,
        pipe: &mut Pipeline,
        op_seq: i64,
        failure: &EngineFailureRecord,
    ) -> Result<()> {
        pipe.cmd("HSET")
            .arg(self.key("engine_result_failures"))
            .arg(op_seq)
            .arg(serde_json::to_string(failure)?)
            .ignore();
        Ok(())
    }

    pub fn queue_delete_engine_failure(&self, pipe: &mut Pipeline, op_seq: i64) {
        pipe.cmd("HDEL")
            .arg(self.key("engine_result_failures"))
            .arg(op_seq)
            .ignore();
    }

    pub fn indicator_values(
        &mut self,
        backtest_id: Uuid,
        from: usize,
        to: usize,
    ) -> Result<Vec<IndicatorRecord>> {
        let key = self.key(&format!("indicator_values:{backtest_id}"));
        let members: Vec<String> = self.connection.zrangebyscore(
            &key,
            i64::try_from(from)?,
            format!("({}", i64::try_from(to)?),
        )?;
        if members.is_empty() {
            return Ok(Vec::new());
        }
        let data_key = self.key(&format!("indicator_values:data:{backtest_id}"));
        let mut pipe = redis::pipe();
        for member in &members {
            pipe.cmd("HGET").arg(&data_key).arg(member);
        }
        let serialized: Vec<Option<String>> = pipe.query(&mut self.connection)?;
        let mut records = serialized
            .into_iter()
            .map(|value| {
                serde_json::from_str::<IndicatorRecord>(
                    value
                        .as_deref()
                        .context("indicator index points to a missing Redis value")?,
                )
                .context("invalid indicator value record in Redis")
            })
            .collect::<Result<Vec<_>>>()?;
        records.sort_by(|left, right| {
            left.completed_at_index
                .cmp(&right.completed_at_index)
                .then_with(|| left.timeframe.cmp(&right.timeframe))
                .then_with(|| left.name.cmp(&right.name))
        });
        Ok(records)
    }

    pub fn queue_indicator_value(
        &self,
        pipe: &mut Pipeline,
        backtest_id: Uuid,
        record: &IndicatorRecord,
    ) -> Result<()> {
        let index_key = self.key(&format!("indicator_values:{backtest_id}"));
        let data_key = self.key(&format!("indicator_values:data:{backtest_id}"));
        let member =
            serde_json::to_string(&(record.completed_at_index, &record.timeframe, &record.name))?;
        pipe.cmd("ZADD")
            .arg(index_key)
            .arg(i64::try_from(record.completed_at_index)?)
            .arg(&member)
            .ignore();
        pipe.cmd("HSET")
            .arg(data_key)
            .arg(member)
            .arg(serde_json::to_string(record)?)
            .ignore();
        Ok(())
    }

    pub fn indicator_markers(
        &mut self,
        backtest_id: Uuid,
        from: usize,
        to: usize,
    ) -> Result<Vec<Value>> {
        let index_key = self.key(&format!("indicator_markers:{backtest_id}"));
        let ids: Vec<String> = self.connection.zrangebyscore(
            &index_key,
            i64::try_from(from)?,
            format!("({}", i64::try_from(to)?),
        )?;
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let data_key = self.key(&format!("indicator_markers:data:{backtest_id}"));
        let mut pipe = redis::pipe();
        for id in &ids {
            pipe.cmd("HGET").arg(&data_key).arg(id);
        }
        let serialized: Vec<Option<String>> = pipe.query(&mut self.connection)?;
        let mut records = serialized
            .into_iter()
            .map(|value| {
                serde_json::from_str::<IndicatorMarkerRecord>(
                    value
                        .as_deref()
                        .context("indicator marker index points to a missing Redis value")?,
                )
                .context("invalid indicator marker record in Redis")
            })
            .collect::<Result<Vec<_>>>()?;
        records.sort_by(|left, right| {
            left.completed_at_index
                .cmp(&right.completed_at_index)
                .then_with(|| left.timeframe.cmp(&right.timeframe))
                .then_with(|| left.name.cmp(&right.name))
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(records.into_iter().map(|record| record.payload).collect())
    }

    pub fn queue_indicator_marker(
        &self,
        pipe: &mut Pipeline,
        backtest_id: Uuid,
        record: &IndicatorMarkerRecord,
    ) -> Result<()> {
        let index_key = self.key(&format!("indicator_markers:{backtest_id}"));
        let data_key = self.key(&format!("indicator_markers:data:{backtest_id}"));
        pipe.cmd("ZADD")
            .arg(index_key)
            .arg(i64::try_from(record.completed_at_index)?)
            .arg(&record.id)
            .ignore();
        pipe.cmd("HSET")
            .arg(data_key)
            .arg(&record.id)
            .arg(serde_json::to_string(record)?)
            .ignore();
        Ok(())
    }

    pub fn strategy_signals(
        &mut self,
        backtest_id: Uuid,
        from: usize,
        to: usize,
    ) -> Result<Vec<Value>> {
        let index_key = self.key(&format!("strategy_signals:{backtest_id}"));
        let ids: Vec<String> = self.connection.zrangebyscore(
            &index_key,
            i64::try_from(from)?,
            format!("({}", i64::try_from(to)?),
        )?;
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let data_key = self.key(&format!("strategy_signals:data:{backtest_id}"));
        let mut pipe = redis::pipe();
        for id in &ids {
            pipe.cmd("HGET").arg(&data_key).arg(id);
        }
        let serialized: Vec<Option<String>> = pipe.query(&mut self.connection)?;
        let mut signals = serialized
            .into_iter()
            .map(|value| {
                let serialized = value
                    .as_deref()
                    .context("strategy signal index points to a missing Redis value")?;
                let record: SignalRecord = serde_json::from_str(serialized)
                    .context("invalid strategy signal record in Redis")?;
                Ok(record)
            })
            .collect::<Result<Vec<_>>>()?;
        signals.sort_by(|left, right| {
            left.completed_at_index
                .cmp(&right.completed_at_index)
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(signals.into_iter().map(|record| record.payload).collect())
    }

    pub fn queue_strategy_signal(
        &self,
        pipe: &mut Pipeline,
        backtest_id: Uuid,
        record: &SignalRecord,
    ) -> Result<()> {
        let index_key = self.key(&format!("strategy_signals:{backtest_id}"));
        let data_key = self.key(&format!("strategy_signals:data:{backtest_id}"));
        pipe.cmd("ZADD")
            .arg(index_key)
            .arg(i64::try_from(record.completed_at_index)?)
            .arg(&record.id)
            .ignore();
        pipe.cmd("HSET")
            .arg(data_key)
            .arg(&record.id)
            .arg(serde_json::to_string(record)?)
            .ignore();
        Ok(())
    }

    pub fn execution_intents(
        &mut self,
        backtest_id: Uuid,
        from: usize,
        to: usize,
    ) -> Result<Vec<Value>> {
        let index_key = self.key(&format!("execution_intents:{backtest_id}"));
        let ids: Vec<String> = self.connection.zrangebyscore(
            &index_key,
            i64::try_from(from)?,
            format!("({}", i64::try_from(to)?),
        )?;
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let data_key = self.key(&format!("execution_intents:data:{backtest_id}"));
        let mut pipe = redis::pipe();
        for id in &ids {
            pipe.cmd("HGET").arg(&data_key).arg(id);
        }
        let serialized: Vec<Option<String>> = pipe.query(&mut self.connection)?;
        let mut records = serialized
            .into_iter()
            .map(|value| {
                serde_json::from_str::<ExecutionRecord>(
                    value
                        .as_deref()
                        .context("execution index points to a missing Redis value")?,
                )
                .context("invalid execution record in Redis")
            })
            .collect::<Result<Vec<_>>>()?;
        records.sort_by(|left, right| {
            left.index
                .cmp(&right.index)
                .then_with(|| left.order.cmp(&right.order))
        });
        Ok(records.into_iter().map(|record| record.payload).collect())
    }

    pub fn queue_execution_intent(
        &self,
        pipe: &mut Pipeline,
        backtest_id: Uuid,
        record: &ExecutionRecord,
    ) -> Result<()> {
        let index_key = self.key(&format!("execution_intents:{backtest_id}"));
        let data_key = self.key(&format!("execution_intents:data:{backtest_id}"));
        pipe.cmd("ZADD")
            .arg(index_key)
            .arg(i64::try_from(record.index)?)
            .arg(&record.id)
            .ignore();
        pipe.cmd("HSET")
            .arg(data_key)
            .arg(&record.id)
            .arg(serde_json::to_string(record)?)
            .ignore();
        Ok(())
    }

    #[cfg(test)]
    pub fn clear(&mut self) -> Result<()> {
        let pattern = format!("{}:*", self.prefix);
        let mut cursor = 0u64;
        loop {
            let (next, keys): (u64, Vec<String>) = redis::cmd("SCAN")
                .arg(cursor)
                .arg("MATCH")
                .arg(&pattern)
                .arg("COUNT")
                .arg(500)
                .query(&mut self.connection)?;
            if !keys.is_empty() {
                let _: usize = self.connection.del(keys)?;
            }
            cursor = next;
            if cursor == 0 {
                break;
            }
        }
        Ok(())
    }
}

pub fn execute_atomic(store: &mut RedisStore, pipe: Pipeline) -> Result<()> {
    pipe.query::<()>(&mut store.connection)
        .context("executing atomic Redis state update")
}
