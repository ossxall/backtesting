use sha2::{Digest, Sha256};

pub(crate) fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

pub(crate) fn sha256_hex(value: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(value);
    format!("{:x}", hasher.finalize())
}

pub(crate) fn validate_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

pub(crate) fn log_openrouter_failure(
    operation: &str,
    category: &'static str,
    http_status: Option<u16>,
) {
    match http_status {
        Some(status) => eprintln!(
            "Remote provider request failed: operation={operation} category={category} http_status={status}"
        ),
        None => {
            eprintln!("Remote provider request failed: operation={operation} category={category}")
        }
    }
}

pub(crate) fn contains_secret_material(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    [
        "sk-or-v1-",
        "sk_live_",
        "ghp_",
        "github_pat_",
        "xoxb-",
        "-----begin private key-----",
        "bearer ",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
        || ["api_key", "api-key", "password", "client_secret"]
            .iter()
            .any(|marker| {
                lower.match_indices(marker).any(|(index, marker)| {
                    let after = lower[index + marker.len()..].trim_start_matches([' ', '\t']);
                    let Some(after) = after.strip_prefix(['=', ':']) else {
                        return false;
                    };
                    let value = after
                        .trim_start_matches([' ', '\t', '"', '\''])
                        .split(['\n', '\r', '"', '\'', ' ', ',', ';'])
                        .next()
                        .unwrap_or_default();
                    value.len() >= 16
                        && !matches!(
                            value.to_ascii_lowercase().as_str(),
                            "your_api_key" | "replace_me" | "placeholder"
                        )
                })
            })
}
