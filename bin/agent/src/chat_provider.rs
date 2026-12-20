use std::time::Duration;

use serde_json::Value;

use crate::{
    config::ChatProvider,
    provider_pacing::{defer_provider_after_rate_limit, wait_for_provider_slot},
};

#[derive(Debug)]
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

/// Send a compatible chat-completions request through exactly the selected provider.
pub(crate) async fn complete_selected_provider(
    providers: &[ChatProvider],
    request: &Value,
    max_response_bytes: usize,
    operation: &str,
) -> std::result::Result<ChatCompletionResponse, ChatProviderError> {
    if providers.len() != 1 {
        return Err(error(
            if providers.is_empty() {
                "provider_not_configured"
            } else {
                "provider_selection_invalid"
            },
            "Exactly one configured chat provider must be selected",
            false,
        ));
    }
    complete_with_provider(&providers[0], request, max_response_bytes, operation).await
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
        let retryable = status.is_server_error() || status.as_u16() == 429;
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

    #[tokio::test]
    async fn rejects_multiple_chat_providers_instead_of_failing_over() {
        let provider = |provider_id| ChatProvider {
            provider_id,
            endpoint: "http://127.0.0.1:1/v1/chat/completions".to_owned(),
            model: "test/model".to_owned(),
            api_key: "test-key".to_owned(),
            timeout_seconds: 1,
            max_context_tokens: 16_000,
            max_output_tokens: 4096,
            http_referer: None,
            x_title: None,
        };
        let error = complete_selected_provider(
            &[provider("openrouter"), provider("opencode")],
            &serde_json::json!({"messages": []}),
            1024,
            "provider_selection_test",
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "provider_selection_invalid");
    }

    #[tokio::test]
    async fn selected_provider_returns_payment_error_without_switching_providers() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!(
            "http://{}/v1/chat/completions",
            listener.local_addr().unwrap()
        );
        let server = serve_once(
            listener,
            "selected-test-key",
            "deepseek-v4.1-flash-free",
            "402 Payment Required",
            r#"{"error":"payment required"}"#,
        );
        let provider = ChatProvider {
            provider_id: "opencode",
            endpoint,
            model: "deepseek-v4.1-flash-free".to_owned(),
            api_key: "selected-test-key".to_owned(),
            timeout_seconds: 5,
            max_context_tokens: 16_000,
            max_output_tokens: 4096,
            http_referer: None,
            x_title: None,
        };
        let error = complete_selected_provider(
            &[provider],
            &serde_json::json!({
                "messages": [{"role": "user", "content": "hello"}]
            }),
            16_384,
            "selected_provider_test",
        )
        .await
        .unwrap_err();
        server.join().unwrap();
        assert_eq!(error.code, "provider_rejected");
        assert!(!error.retryable);
    }
}
