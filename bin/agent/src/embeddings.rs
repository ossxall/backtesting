use anyhow::{Context, Result, bail};
use backtesting_memory::EmbeddingVector;
use serde::{Deserialize, Serialize};
use std::time::Duration;

use crate::{
    config::MemoryConfig,
    provider_pacing::{defer_provider_after_rate_limit, wait_for_provider_slot},
};

const MAX_BATCH_SIZE: usize = 64;
const MAX_INPUT_BYTES: usize = 16_384;
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone)]
pub(crate) struct EmbeddingClient {
    config: MemoryConfig,
    api_key: Option<String>,
    client: reqwest::Client,
}

#[derive(Serialize)]
struct EmbeddingRequest<'a> {
    model: &'a str,
    input: &'a [String],
    encoding_format: &'static str,
}

#[derive(Deserialize)]
struct EmbeddingResponse {
    model: String,
    data: Vec<EmbeddingDatum>,
}

#[derive(Deserialize)]
struct EmbeddingDatum {
    index: usize,
    embedding: Vec<f32>,
}

impl EmbeddingClient {
    pub(crate) fn new(config: &MemoryConfig, api_key: Option<String>) -> Result<Option<Self>> {
        if !config.embeddings_enabled {
            return Ok(None);
        }
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(config.embedding_timeout_seconds))
            .build()
            .context("could not initialize the OpenCode embedding client")?;
        Ok(Some(Self {
            config: config.clone(),
            api_key,
            client,
        }))
    }

    pub(crate) fn model_id(&self) -> &str {
        &self.config.embedding_model_id
    }

    pub(crate) fn model_revision(&self) -> &str {
        &self.config.embedding_model_revision
    }

    pub(crate) async fn embed(&self, inputs: &[String]) -> Result<Vec<EmbeddingVector>> {
        if inputs.is_empty() {
            return Ok(Vec::new());
        }
        if inputs.len() > MAX_BATCH_SIZE {
            bail!("embedding batch exceeds the supported size");
        }
        if inputs
            .iter()
            .any(|input| input.trim().is_empty() || input.len() > MAX_INPUT_BYTES)
        {
            bail!("embedding input is empty or exceeds its byte limit");
        }
        let api_key = self
            .api_key
            .as_deref()
            .filter(|key| !key.trim().is_empty())
            .context("OPENCODE_API_KEY is required for semantic memory search")?;

        wait_for_provider_slot("opencode").await;
        let mut response = self
            .client
            .post(&self.config.embedding_endpoint)
            .bearer_auth(api_key)
            .json(&EmbeddingRequest {
                model: &self.config.embedding_model_id,
                input: inputs,
                encoding_format: "float",
            })
            .send()
            .await
            .context("OpenCode embedding API is unavailable")?;
        let status = response.status();
        if !status.is_success() {
            if status.as_u16() == 429 {
                let retry_after = response
                    .headers()
                    .get(reqwest::header::RETRY_AFTER)
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_owned);
                defer_provider_after_rate_limit("opencode", retry_after.as_deref()).await;
            }
            bail!("OpenCode embedding API returned HTTP {status}");
        }
        let mut response_body = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .context("could not read OpenCode embedding response")?
        {
            if response_body.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
                bail!("OpenCode embedding response exceeds its size limit");
            }
            response_body.extend_from_slice(&chunk);
        }
        let mut response: EmbeddingResponse = serde_json::from_slice(&response_body)
            .context("OpenCode embedding API returned an invalid response")?;
        if response.data.len() != inputs.len() || response.model != self.config.embedding_model_id {
            bail!("OpenCode embedding response does not match the request");
        }
        response.data.sort_by_key(|item| item.index);
        if response
            .data
            .iter()
            .enumerate()
            .any(|(index, item)| item.index != index)
        {
            bail!("OpenCode embedding response contained invalid vector indexes");
        }

        response
            .data
            .into_iter()
            .map(|item| {
                if item.embedding.len() != self.config.embedding_dimensions
                    || item.embedding.iter().any(|value| !value.is_finite())
                {
                    bail!("OpenCode embedding response contained an invalid vector");
                }
                let norm = item
                    .embedding
                    .iter()
                    .map(|value| f64::from(*value) * f64::from(*value))
                    .sum::<f64>()
                    .sqrt();
                if !norm.is_finite() || norm <= f64::EPSILON {
                    bail!("OpenCode embedding response contained a zero vector");
                }
                let values = item
                    .embedding
                    .into_iter()
                    .map(|value| (f64::from(value) / norm) as f32)
                    .collect();
                Ok(EmbeddingVector {
                    model_id: self.config.embedding_model_id.clone(),
                    model_revision: self.config.embedding_model_revision.clone(),
                    values,
                })
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::TcpListener,
        thread,
    };

    #[tokio::test]
    async fn uses_opencode_auth_and_normalizes_vectors() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut content_length = 0usize;
            let mut authorized = false;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                if line
                    .trim_end()
                    .eq_ignore_ascii_case("authorization: bearer test-key")
                {
                    authorized = true;
                }
                if let Some(value) = line
                    .strip_prefix("content-length:")
                    .or_else(|| line.strip_prefix("Content-Length:"))
                {
                    content_length = value.trim().parse().unwrap();
                }
            }
            let mut body = vec![0; content_length];
            reader.read_exact(&mut body).unwrap();
            let request: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert!(authorized);
            assert_eq!(request["model"], "qwen3-embedding-8b");
            assert_eq!(request["input"][0], "a query");
            assert_eq!(request["encoding_format"], "float");

            let response = serde_json::json!({
                "model": "qwen3-embedding-8b",
                "data": [{
                    "index": 0,
                    "embedding": [3.0, 4.0]
                }]
            })
            .to_string();
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                response.len(),
                response
            )
            .unwrap();
        });

        let config = MemoryConfig {
            embeddings_enabled: true,
            auto_learn_from_sessions: false,
            embedding_endpoint: format!("http://{address}/v1/embeddings"),
            embedding_model_id: "qwen3-embedding-8b".to_owned(),
            embedding_model_revision: "opencode-current".to_owned(),
            embedding_api_key_env: "OPENCODE_API_KEY".to_owned(),
            embedding_dimensions: 2,
            embedding_timeout_seconds: 5,
            minimum_similarity: 0.35,
        };
        let client = EmbeddingClient::new(&config, Some("test-key".to_owned()))
            .unwrap()
            .unwrap();
        let vectors = client.embed(&["a query".to_owned()]).await.unwrap();
        server.join().unwrap();

        assert_eq!(vectors.len(), 1);
        assert!((vectors[0].values[0] - 0.6).abs() < 0.0001);
        assert!((vectors[0].values[1] - 0.8).abs() < 0.0001);
    }
}
