use std::time::Duration;

use serde_json::Value;

use crate::{
    config::ChatProvider,
    provider_pacing::{defer_provider_after_rate_limit, wait_for_provider_slot},
};

pub(crate) struct ChatCompletionResponse {
    pub bytes: Vec<u8>,
    pub status: u16,
    pub provider_id: &'static str,
    pub model_id: String,
}

#[derive(Debug)]
pub(crate) struct ChatProviderError {
    pub code: &'static str,
    pub message: String,
    pub retryable: bool,
}

impl std::fmt::Display for ChatProviderError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}", self.message)
    }
}

impl std::error::Error for ChatProviderError {}

/// Send a compatible chat-completions request, trying configured providers in order.
/// Transport failures, HTTP 402/429, and server errors trigger the next provider.
pub(crate) async fn complete_with_fallback(
    providers: &[ChatProvider],
    request: &Value,
    max_response_bytes: usize,
    operation: &str,
) -> std::result::Result<ChatCompletionResponse, ChatProviderError> {
    if providers.is_empty() {
        return Err(error(
            "provider_not_configured",
            "No chat provider credential is configured",
            false,
        ));
    }

    let mut last_error = None;
    for (index, provider) in providers.iter().enumerate() {
        match complete_with_provider(provider, request, max_response_bytes, operation).await {
            Ok(response) => return Ok(response),
            Err(provider_error) if provider_error.retryable && index + 1 < providers.len() => {
                let fallback = &providers[index + 1];
                eprintln!(
                    "chat provider fallback: operation={operation} primary={} fallback={} category={}",
                    provider.provider_id, fallback.provider_id, provider_error.code
                );
                last_error = Some(provider_error);
            }
            Err(provider_error) => return Err(provider_error),
        }
    }

    Err(last_error.unwrap_or_else(|| {
        error(
            "provider_request_failed",
            "All configured chat providers failed",
            true,
        )
    }))
}

async fn complete_with_provider(
    provider: &ChatProvider,
    request: &Value,
    max_response_bytes: usize,
    operation: &str,
) -> std::result::Result<ChatCompletionResponse, ChatProviderError> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(provider.timeout_seconds))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| {
            error(
                "provider_config",
                "Provider configuration is invalid",
                false,
            )
        })?;

    let mut request_body = request.clone();
    let Some(body_object) = request_body.as_object_mut() else {
        return Err(error(
            "provider_request_invalid",
            "Chat completion request must be a JSON object",
            false,
        ));
    };
    body_object.insert("model".to_owned(), Value::String(provider.model.clone()));

    wait_for_provider_slot(provider.provider_id).await;
    let mut builder = client
        .post(&provider.endpoint)
        .bearer_auth(&provider.api_key)
        .json(&request_body);
    if let Some(referer) = &provider.http_referer {
        builder = builder.header("HTTP-Referer", referer);
    }
    if let Some(title) = &provider.x_title {
        builder = builder.header("X-Title", title);
    }

    let response = builder.send().await.map_err(|network_error| {
        let (code, message, retryable) = if network_error.is_timeout() {
            ("provider_timeout", "Provider request timed out", true)
        } else if network_error.is_connect() {
            ("provider_unavailable", "Provider is unavailable", true)
        } else {
            ("provider_request_failed", "Provider request failed", false)
        };
        eprintln!(
            "chat provider transport failure: operation={operation} provider={} category={code}",
            provider.provider_id
        );
        error(code, message, retryable)
    })?;

    let status = response.status();
    if !status.is_success() {
        if status.as_u16() == 429 {
            let retry_after = response
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned);
            defer_provider_after_rate_limit(provider.provider_id, retry_after.as_deref()).await;
        }
        let retryable = status.is_server_error() || matches!(status.as_u16(), 402 | 429);
        eprintln!(
            "chat provider HTTP failure: operation={operation} provider={} status={} retryable={retryable}",
            provider.provider_id,
            status.as_u16()
        );
        return Err(error(
            if retryable {
                "provider_transient"
            } else {
                "provider_rejected"
            },
            &format!("Provider returned HTTP {}", status.as_u16()),
            retryable,
        ));
    }

    let mut response = response;
    let mut bytes = Vec::new();
    loop {
        let chunk = response.chunk().await.map_err(|_| {
            error(
                "provider_response_invalid",
                "Provider response could not be read",
                true,
            )
        })?;
        let Some(chunk) = chunk else { break };
        if bytes.len().saturating_add(chunk.len()) > max_response_bytes {
            return Err(error(
                "provider_response_too_large",
                "Provider response exceeded the configured size limit",
                false,
            ));
        }
        bytes.extend_from_slice(&chunk);
    }

    Ok(ChatCompletionResponse {
        bytes,
        status: status.as_u16(),
        provider_id: provider.provider_id,
        model_id: provider.model.clone(),
    })
}

fn error(code: &'static str, message: &str, retryable: bool) -> ChatProviderError {
    ChatProviderError {
        code,
        message: message.to_owned(),
        retryable,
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

    fn serve_once(
        listener: TcpListener,
        expected_key: &'static str,
        expected_model: &'static str,
        status: &'static str,
        response_body: &'static str,
    ) -> thread::JoinHandle<()> {
        thread::spawn(move || {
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
                let lower = line.to_ascii_lowercase();
                if lower.trim_end()
                    == format!("authorization: bearer {expected_key}").to_ascii_lowercase()
                {
                    authorized = true;
                }
                if let Some(value) = lower.strip_prefix("content-length:") {
                    content_length = value.trim().parse().unwrap();
                }
            }
            let mut body = vec![0; content_length];
            reader.read_exact(&mut body).unwrap();
            let body: Value = serde_json::from_slice(&body).unwrap();
            assert!(authorized);
            assert_eq!(body["model"], expected_model);

            write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                response_body.len()
            )
            .unwrap();
        })
    }

    async fn assert_fallback_after_primary_error(
        primary_status: &'static str,
        primary_id: &'static str,
        fallback_id: &'static str,
    ) {
        let primary_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let primary_endpoint = format!(
            "http://{}/v1/chat/completions",
            primary_listener.local_addr().unwrap()
        );
        let fallback_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let fallback_endpoint = format!(
            "http://{}/v1/chat/completions",
            fallback_listener.local_addr().unwrap()
        );
        let primary_server = serve_once(
            primary_listener,
            "primary-test-key",
            "primary/model",
            primary_status,
            r#"{"error":"temporarily unavailable"}"#,
        );
        let fallback_server = serve_once(
            fallback_listener,
            "fallback-test-key",
            "deepseek-v4.1-flash-free",
            "200 OK",
            r#"{"id":"fallback-test","object":"chat.completion","model":"deepseek-v4.1-flash-free","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}"#,
        );

        let providers = vec![
            ChatProvider {
                provider_id: primary_id,
                endpoint: primary_endpoint,
                model: "primary/model".to_owned(),
                api_key: "primary-test-key".to_owned(),
                timeout_seconds: 5,
                max_context_tokens: 16_000,
                max_output_tokens: 4096,
                http_referer: None,
                x_title: None,
            },
            ChatProvider {
                provider_id: fallback_id,
                endpoint: fallback_endpoint,
                model: "deepseek-v4.1-flash-free".to_owned(),
                api_key: "fallback-test-key".to_owned(),
                timeout_seconds: 5,
                max_context_tokens: 16_000,
                max_output_tokens: 4096,
                http_referer: None,
                x_title: None,
            },
        ];
        let response = complete_with_fallback(
            &providers,
            &serde_json::json!({
                "model": "initial/model",
                "messages": [{"role": "user", "content": "hello"}]
            }),
            16_384,
            "fallback_test",
        )
        .await
        .unwrap();

        primary_server.join().unwrap();
        fallback_server.join().unwrap();
        assert_eq!(response.provider_id, fallback_id);
        assert_eq!(response.model_id, "deepseek-v4.1-flash-free");
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.bytes).unwrap();
        assert_eq!(
            body.pointer("/choices/0/message/content"),
            Some(&Value::String("ok".to_owned()))
        );
    }

    #[tokio::test]
    async fn falls_back_after_server_error_and_payment_required() {
        assert_fallback_after_primary_error(
            "503 Service Unavailable",
            "test-primary-503",
            "test-fallback-503",
        )
        .await;
        assert_fallback_after_primary_error(
            "402 Payment Required",
            "test-primary-402",
            "test-fallback-402",
        )
        .await;
    }
}
