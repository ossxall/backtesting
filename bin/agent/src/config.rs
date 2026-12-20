use anyhow::{Context, Result, bail};
use serde::Deserialize;
use std::{fs, path::Path};

const OPENCODE_CHAT_ENDPOINT: &str = "https://opencode.ai/inference/openai/v1/chat/completions";
const OPENCODE_CHAT_MODEL: &str = "deepseek-v4.1-flash-free";

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub config_version: u32,
    pub active_profile: String,
    pub agent: AgentConfig,
    pub resources: ResourceConfig,
    pub knowledge: KnowledgeConfig,
    #[serde(default)]
    pub memory: MemoryConfig,
    pub validation: ValidationConfig,
    pub privacy: PrivacyConfig,
    pub profiles: ProfilesConfig,
    pub storage: StorageConfig,
    pub engine: EngineConfig,
    pub master: MasterConfig,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentConfig {
    pub listen_host: String,
    pub listen_port: u16,
    pub session_token_env: String,
    pub allowed_ui_origin: String,
    pub max_request_body_bytes: usize,
    pub max_user_message_bytes: usize,
    pub max_provider_response_bytes: usize,
    pub operation_timeout_seconds: u64,
    pub max_queued_operations: usize,
    pub max_concurrent_heavy_operations: usize,
    pub max_transient_retries: u8,
    #[serde(default = "default_proposal_ttl_seconds")]
    pub proposal_ttl_seconds: u64,
    pub approval_ttl_seconds: u64,
}

fn default_proposal_ttl_seconds() -> u64 {
    86_400
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResourceConfig {
    pub memory_max_bytes: u64,
    pub memory_high_bytes: u64,
    pub sqlite_cache_bytes: u64,
    pub knowledge_db_max_bytes: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KnowledgeConfig {
    pub timeout_seconds: u64,
    pub max_retrieved_fragments: usize,
    pub max_fragment_bytes: usize,
    pub metadata_retention_days: u64,
    pub max_source_bytes_per_file: usize,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MemoryConfig {
    pub embeddings_enabled: bool,
    #[serde(default)]
    pub auto_learn_from_sessions: bool,
    pub embedding_endpoint: String,
    pub embedding_model_id: String,
    pub embedding_model_revision: String,
    #[serde(default = "default_embedding_api_key_env")]
    pub embedding_api_key_env: String,
    pub embedding_dimensions: usize,
    pub embedding_timeout_seconds: u64,
    pub minimum_similarity: f32,
}

fn default_embedding_api_key_env() -> String {
    "OPENCODE_API_KEY".to_owned()
}

impl Default for MemoryConfig {
    fn default() -> Self {
        Self {
            embeddings_enabled: false,
            auto_learn_from_sessions: false,
            embedding_endpoint: "https://opencode.ai/inference/openai/v1/embeddings".to_owned(),
            embedding_model_id: "qwen3-embedding-8b".to_owned(),
            embedding_model_revision: "opencode-current".to_owned(),
            embedding_api_key_env: default_embedding_api_key_env(),
            embedding_dimensions: 4096,
            embedding_timeout_seconds: 30,
            minimum_similarity: 0.35,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ValidationConfig {
    pub static_validation_timeout_seconds: u64,
    pub isolated_validation_timeout_seconds: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PrivacyConfig {
    pub log_full_prompts: bool,
    pub log_full_responses: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProfilesConfig {
    pub development: DevelopmentProfile,
    pub production_mock: MockProfile,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DevelopmentProfile {
    pub provider: String,
    pub remote_generation_enabled: bool,
    pub use_synthetic_or_non_sensitive_data: bool,
    #[serde(default)]
    pub opencode: Option<OpenCodeConfig>,
    // Kept only so existing configuration files can migrate on load.
    #[serde(default)]
    pub openrouter: Option<OpenRouterConfig>,
    #[serde(default)]
    #[serde(rename = "fallback")]
    pub legacy_fallback: Option<LegacyFallbackProviderConfig>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OpenCodeConfig {
    pub endpoint: String,
    pub model: String,
    pub api_key_env: String,
    pub timeout_seconds: u64,
    pub max_context_tokens: u32,
    pub max_output_tokens: u32,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OpenRouterConfig {
    pub endpoint: String,
    pub model: String,
    pub api_key_env: String,
    pub timeout_seconds: u64,
    pub max_context_tokens: u32,
    pub max_output_tokens: u32,
    pub http_referer: String,
    pub x_title: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LegacyFallbackProviderConfig {
    pub provider: String,
    pub endpoint: String,
    pub model: String,
    pub api_key_env: String,
    pub timeout_seconds: u64,
    pub max_context_tokens: u32,
    pub max_output_tokens: u32,
}

#[derive(Clone)]
pub struct ChatProvider {
    pub provider_id: &'static str,
    pub endpoint: String,
    pub model: String,
    pub api_key: String,
    pub timeout_seconds: u64,
    pub max_context_tokens: u32,
    pub max_output_tokens: u32,
    pub http_referer: Option<String>,
    pub x_title: Option<String>,
}

impl DevelopmentProfile {
    /// Return only the chat provider selected by this profile.
    /// API keys are deliberately excluded from `Debug` output and never loaded from TOML.
    pub fn chat_providers(&self) -> Vec<ChatProvider> {
        let provider = match self.provider.as_str() {
            "openrouter" => self.openrouter.as_ref().map(|config| {
                (
                    "openrouter",
                    &config.endpoint,
                    &config.model,
                    &config.api_key_env,
                    config.timeout_seconds,
                    config.max_context_tokens,
                    config.max_output_tokens,
                    Some(&config.http_referer),
                    Some(&config.x_title),
                )
            }),
            "opencode" => self.opencode.as_ref().map(|config| {
                (
                    "opencode",
                    &config.endpoint,
                    &config.model,
                    &config.api_key_env,
                    config.timeout_seconds,
                    config.max_context_tokens,
                    config.max_output_tokens,
                    None,
                    None,
                )
            }),
            _ => None,
        };
        let Some((
            provider_id,
            endpoint,
            model,
            api_key_env,
            timeout,
            context,
            output,
            referer,
            title,
        )) = provider
        else {
            return Vec::new();
        };
        let Ok(api_key) = std::env::var(api_key_env) else {
            return Vec::new();
        };
        if api_key.trim().is_empty() {
            return Vec::new();
        }
        vec![ChatProvider {
            provider_id,
            endpoint: endpoint.clone(),
            model: model.clone(),
            api_key,
            timeout_seconds: timeout,
            max_context_tokens: context,
            max_output_tokens: output,
            http_referer: referer.cloned(),
            x_title: title.cloned(),
        }]
    }

    pub fn configured_chat_providers(&self) -> Vec<(&'static str, &str)> {
        match self.provider.as_str() {
            "openrouter" => self
                .openrouter
                .as_ref()
                .map(|provider| vec![("openrouter", provider.model.as_str())])
                .unwrap_or_default(),
            "opencode" => self
                .opencode
                .as_ref()
                .map(|provider| vec![("opencode", provider.model.as_str())])
                .unwrap_or_default(),
            _ => Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MockProfile {
    pub provider: String,
    pub remote_generation_enabled: bool,
    pub network_enabled: bool,
    pub contract_version: String,
    pub fixture_directory: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StorageConfig {
    pub sqlite_schema_version: u32,
    pub log_retention_days: u64,
    pub allow_user_deletion: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EngineConfig {
    pub base_url: String,
    pub contract_version: String,
    pub static_timeout_seconds: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MasterConfig {
    pub base_url: String,
    pub timeout_seconds: u64,
}

impl Config {
    pub fn load(path: &Path) -> Result<Self> {
        let contents = fs::read_to_string(path)
            .with_context(|| format!("could not read config {}", path.display()))?;
        let mut config: Self = toml::from_str(&contents)
            .with_context(|| format!("invalid TOML config {}", path.display()))?;
        if let Some(openrouter) = config.profiles.development.openrouter.as_mut() {
            if let Ok(model) = std::env::var("OPENROUTER_MODEL")
                && !model.trim().is_empty()
            {
                openrouter.model = model;
            }
            if let Ok(timeout) = std::env::var("OPENROUTER_TIMEOUT") {
                openrouter.timeout_seconds = timeout
                    .parse()
                    .context("OPENROUTER_TIMEOUT must be an integer number of seconds")?;
            }
        }
        migrate_legacy_chat_provider_config(&mut config.profiles.development);
        migrate_legacy_embedding_config(&mut config.memory);
        config.validate()?;
        Ok(config)
    }

    pub fn validate(&self) -> Result<()> {
        if self.config_version != 1 {
            bail!("config_version must be 1");
        }
        if self.active_profile != "development" && self.active_profile != "production_mock" {
            bail!("active_profile must be development or production_mock");
        }
        if self.agent.listen_host != "127.0.0.1" && self.agent.listen_host != "::1" {
            bail!("agent.listen_host must be a loopback address");
        }
        if !(65_536..=4_194_304).contains(&self.agent.max_request_body_bytes)
            || self.agent.max_user_message_bytes == 0
            || self.agent.max_provider_response_bytes == 0
            || self.agent.listen_port == 0
            || !(1..=16).contains(&self.agent.max_queued_operations)
            || self.agent.max_concurrent_heavy_operations != 1
            || !(30..=600).contains(&self.agent.operation_timeout_seconds)
            || self.agent.max_transient_retries != 2
            || self.agent.approval_ttl_seconds < 60
            || self.agent.approval_ttl_seconds > 3600
            || !(60..=604_800).contains(&self.agent.proposal_ttl_seconds)
        {
            bail!("agent limits are missing or outside their supported ranges");
        }
        if self.resources.memory_max_bytes != 500_000_000 {
            bail!("resources.memory_max_bytes is fixed at 500000000");
        }
        in_range(
            self.resources.memory_high_bytes,
            300_000_000,
            450_000_000,
            "memory_high_bytes",
        )?;
        in_range(
            self.resources.sqlite_cache_bytes,
            4_194_304,
            67_108_864,
            "sqlite_cache_bytes",
        )?;
        in_range(
            self.resources.knowledge_db_max_bytes,
            67_108_864,
            10_737_418_240,
            "knowledge_db_max_bytes",
        )?;
        if self.knowledge.max_source_bytes_per_file != 262_144 {
            bail!("knowledge.max_source_bytes_per_file must match the engine limit (262144)");
        }
        in_range(
            self.knowledge.max_retrieved_fragments,
            1,
            32,
            "max_retrieved_fragments",
        )?;
        in_range(
            self.knowledge.max_fragment_bytes,
            1024,
            32768,
            "max_fragment_bytes",
        )?;
        in_range(
            self.knowledge.timeout_seconds,
            1,
            30,
            "knowledge.timeout_seconds",
        )?;
        if self.memory.embedding_endpoint != "https://opencode.ai/inference/openai/v1/embeddings" {
            bail!("memory.embedding_endpoint must use the OpenCode embeddings API");
        }
        if self.memory.embedding_api_key_env != "OPENCODE_API_KEY" {
            bail!("memory embedding credentials must come from OPENCODE_API_KEY");
        }
        if self.memory.embedding_model_id.trim().is_empty()
            || self.memory.embedding_model_id.len() > 256
            || self.memory.embedding_model_revision.trim().is_empty()
            || self.memory.embedding_model_revision.len() > 256
        {
            bail!("memory embedding model metadata is invalid");
        }
        in_range(
            self.memory.embedding_dimensions,
            1,
            4096,
            "memory.embedding_dimensions",
        )?;
        in_range(
            self.memory.embedding_timeout_seconds,
            1,
            120,
            "memory.embedding_timeout_seconds",
        )?;
        if !self.memory.minimum_similarity.is_finite()
            || !(0.0..=1.0).contains(&self.memory.minimum_similarity)
        {
            bail!("memory.minimum_similarity must be between 0 and 1");
        }
        if self.knowledge.metadata_retention_days > 30 || self.storage.log_retention_days > 30 {
            bail!("metadata and log retention cannot exceed 30 days");
        }
        in_range(
            self.validation.static_validation_timeout_seconds,
            5,
            120,
            "static_validation_timeout_seconds",
        )?;
        in_range(
            self.validation.isolated_validation_timeout_seconds,
            10,
            300,
            "isolated_validation_timeout_seconds",
        )?;
        if self.engine.static_timeout_seconds != self.validation.static_validation_timeout_seconds {
            bail!("engine and validation static timeouts must match");
        }
        in_range(
            self.agent.max_user_message_bytes,
            1024,
            65_536,
            "max_user_message_bytes",
        )?;
        in_range(
            self.agent.max_provider_response_bytes,
            16_384,
            1_048_576,
            "max_provider_response_bytes",
        )?;
        let development = &self.profiles.development;
        if development.provider != "openrouter" && development.provider != "opencode" {
            bail!("development.provider must be openrouter or opencode");
        }
        if development
            .legacy_fallback
            .as_ref()
            .is_some_and(|legacy| legacy.provider != "opencode")
        {
            bail!("legacy fallback configuration is only valid for OpenCode migration");
        }
        if self.profiles.production_mock.provider != "company_api_mock" {
            bail!("provider does not match the selected deployment profile contract");
        }
        if let Some(openrouter) = &development.openrouter {
            in_range(
                openrouter.max_context_tokens,
                1024,
                32_000,
                "openrouter.max_context_tokens",
            )?;
            in_range(
                openrouter.max_output_tokens,
                256,
                8192,
                "openrouter.max_output_tokens",
            )?;
            in_range(
                openrouter.timeout_seconds,
                10,
                180,
                "openrouter.timeout_seconds",
            )?;
            if openrouter.endpoint != "https://openrouter.ai/api/v1/chat/completions"
                || openrouter.api_key_env != "OPENROUTER_API_KEY"
                || openrouter.model.trim().is_empty()
                || openrouter.model.len() > 256
                || openrouter.http_referer != "http://localhost"
                || openrouter.x_title != "Backtesting agent test"
            {
                bail!("OpenRouter configuration does not match its development API contract");
            }
        }
        if let Some(opencode) = &development.opencode {
            in_range(
                opencode.max_context_tokens,
                1024,
                32_000,
                "opencode.max_context_tokens",
            )?;
            in_range(
                opencode.max_output_tokens,
                256,
                8192,
                "opencode.max_output_tokens",
            )?;
            in_range(
                opencode.timeout_seconds,
                10,
                180,
                "opencode.timeout_seconds",
            )?;
            if opencode.endpoint != OPENCODE_CHAT_ENDPOINT
                || opencode.model != OPENCODE_CHAT_MODEL
                || opencode.api_key_env != "OPENCODE_API_KEY"
            {
                bail!("OpenCode configuration must use DeepSeek with OPENCODE_API_KEY");
            }
        }
        match development.provider.as_str() {
            "openrouter" if development.openrouter.is_none() => {
                bail!("OpenRouter must be configured when selected")
            }
            "opencode" if development.opencode.is_none() => {
                bail!("OpenCode must be configured when selected")
            }
            _ => {}
        }
        in_range(
            self.master.timeout_seconds,
            1,
            120,
            "master.timeout_seconds",
        )?;
        if self.profiles.production_mock.network_enabled
            || self.profiles.production_mock.remote_generation_enabled
        {
            bail!("production_mock must not enable network or real generation");
        }
        if self.privacy.log_full_prompts || self.privacy.log_full_responses {
            bail!("full prompt and response logging is prohibited");
        }
        if !self
            .profiles
            .development
            .use_synthetic_or_non_sensitive_data
        {
            bail!("development remote generation is restricted to synthetic or non-sensitive data");
        }
        if self.profiles.production_mock.contract_version != "company-provider.v1"
            || self
                .profiles
                .production_mock
                .fixture_directory
                .starts_with('/')
            || self
                .profiles
                .production_mock
                .fixture_directory
                .contains("..")
        {
            bail!("production mock contract or fixture path is invalid");
        }
        if self.storage.sqlite_schema_version != 2 {
            bail!("config storage schema version must be 2");
        }
        let origin = reqwest::Url::parse(&self.agent.allowed_ui_origin)
            .context("agent.allowed_ui_origin is invalid")?;
        if origin.scheme() != "http"
            || !matches!(
                origin.host_str(),
                Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
            )
        {
            bail!("agent.allowed_ui_origin must be a local HTTP origin");
        }
        validate_local_url(&self.engine.base_url, "engine.base_url")?;
        validate_local_url(&self.master.base_url, "master.base_url")?;
        if origin.path() != "/"
            || origin.query().is_some()
            || origin.fragment().is_some()
            || !origin.username().is_empty()
            || origin.password().is_some()
        {
            bail!("agent.allowed_ui_origin must be an origin without credentials or a path");
        }
        Ok(())
    }
}

fn migrate_legacy_chat_provider_config(profile: &mut DevelopmentProfile) {
    if profile.opencode.is_some() {
        return;
    }

    let legacy_fallback = profile.legacy_fallback.as_ref();
    let legacy_primary = profile.openrouter.as_ref();
    profile.opencode = Some(OpenCodeConfig {
        endpoint: legacy_fallback
            .map(|config| config.endpoint.clone())
            .unwrap_or_else(|| OPENCODE_CHAT_ENDPOINT.to_owned()),
        model: legacy_fallback
            .map(|config| config.model.clone())
            .unwrap_or_else(|| OPENCODE_CHAT_MODEL.to_owned()),
        api_key_env: legacy_fallback
            .map(|config| config.api_key_env.clone())
            .unwrap_or_else(|| "OPENCODE_API_KEY".to_owned()),
        timeout_seconds: legacy_fallback
            .map(|config| config.timeout_seconds)
            .or_else(|| legacy_primary.map(|config| config.timeout_seconds))
            .unwrap_or(120),
        max_context_tokens: legacy_fallback
            .map(|config| config.max_context_tokens)
            .or_else(|| legacy_primary.map(|config| config.max_context_tokens))
            .unwrap_or(16_000),
        max_output_tokens: legacy_fallback
            .map(|config| config.max_output_tokens)
            .or_else(|| legacy_primary.map(|config| config.max_output_tokens))
            .unwrap_or(4096),
    });
}

fn migrate_legacy_embedding_config(memory: &mut MemoryConfig) {
    if memory.embedding_endpoint == "https://openrouter.ai/api/v1/embeddings"
        && memory.embedding_model_id == "qwen/qwen3-embedding-8b"
    {
        memory.embedding_endpoint = "https://opencode.ai/inference/openai/v1/embeddings".to_owned();
        memory.embedding_model_id = "qwen3-embedding-8b".to_owned();
        if memory.embedding_model_revision == "openrouter-current" {
            memory.embedding_model_revision = "opencode-current".to_owned();
        }
    }
}

fn in_range<T>(value: T, min: T, max: T, name: &str) -> Result<()>
where
    T: PartialOrd + std::fmt::Display,
{
    if value < min || value > max {
        bail!("{name}={value} is outside the allowed range {min}..={max}");
    }
    Ok(())
}

fn validate_local_url(value: &str, name: &str) -> Result<()> {
    let url = reqwest::Url::parse(value).with_context(|| format!("{name} is invalid"))?;
    if url.scheme() != "http"
        || !matches!(
            url.host_str(),
            Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
        )
    {
        bail!("{name} must point to a local HTTP service");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn example_config_parses_and_validates() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("config.example.toml");
        let config = Config::load(&path);
        assert!(config.is_ok(), "{config:?}");
        let mut config = config.unwrap();
        assert_eq!(config.agent.proposal_ttl_seconds, 86_400);
        assert_eq!(config.agent.approval_ttl_seconds, 600);
        assert_eq!(config.profiles.development.provider, "opencode");
        assert_eq!(
            config.profiles.development.opencode.as_ref().unwrap().model,
            "deepseek-v4.1-flash-free"
        );
        assert!(config.profiles.development.openrouter.is_some());
        assert_eq!(
            config.profiles.development.configured_chat_providers(),
            vec![("opencode", "deepseek-v4.1-flash-free")]
        );
        config.profiles.development.provider = "openrouter".to_owned();
        assert_eq!(
            config.profiles.development.configured_chat_providers(),
            vec![("openrouter", "deepseek/deepseek-v4.1-flash-1214")]
        );
        assert_eq!(config.memory.embedding_model_id, "qwen3-embedding-8b");
        assert_eq!(config.memory.embedding_api_key_env, "OPENCODE_API_KEY");
    }

    #[test]
    fn legacy_openrouter_embedding_defaults_migrate_to_opencode() {
        let mut memory = MemoryConfig::default();
        memory.embedding_endpoint = "https://openrouter.ai/api/v1/embeddings".to_owned();
        memory.embedding_model_id = "qwen/qwen3-embedding-8b".to_owned();
        memory.embedding_model_revision = "openrouter-current".to_owned();

        migrate_legacy_embedding_config(&mut memory);

        assert_eq!(
            memory.embedding_endpoint,
            "https://opencode.ai/inference/openai/v1/embeddings"
        );
        assert_eq!(memory.embedding_model_id, "qwen3-embedding-8b");
        assert_eq!(memory.embedding_model_revision, "opencode-current");
    }

    #[test]
    fn legacy_fallback_config_migrates_without_overriding_provider_selection() {
        let mut profile = DevelopmentProfile {
            provider: "openrouter".to_owned(),
            remote_generation_enabled: true,
            use_synthetic_or_non_sensitive_data: true,
            opencode: None,
            openrouter: Some(OpenRouterConfig {
                endpoint: "https://openrouter.ai/api/v1/chat/completions".to_owned(),
                model: "primary/model".to_owned(),
                api_key_env: "OPENROUTER_API_KEY".to_owned(),
                timeout_seconds: 120,
                max_context_tokens: 16_000,
                max_output_tokens: 4096,
                http_referer: "http://localhost".to_owned(),
                x_title: "Backtesting agent test".to_owned(),
            }),
            legacy_fallback: Some(LegacyFallbackProviderConfig {
                provider: "opencode".to_owned(),
                endpoint: OPENCODE_CHAT_ENDPOINT.to_owned(),
                model: OPENCODE_CHAT_MODEL.to_owned(),
                api_key_env: "OPENCODE_API_KEY".to_owned(),
                timeout_seconds: 120,
                max_context_tokens: 16_000,
                max_output_tokens: 4096,
            }),
        };

        migrate_legacy_chat_provider_config(&mut profile);

        assert_eq!(profile.provider, "openrouter");
        assert_eq!(
            profile.opencode.as_ref().unwrap().model,
            OPENCODE_CHAT_MODEL
        );
        assert_eq!(
            profile.configured_chat_providers(),
            vec![("openrouter", "primary/model")]
        );
    }

    #[test]
    fn legacy_config_without_memory_section_defaults_to_fts_only() {
        let contents = include_str!("../config.example.toml");
        let before_memory = contents.split("[memory]\n").next().unwrap();
        let after_memory = contents.split("\n[validation]").nth(1).unwrap();
        let legacy_contents = format!("{before_memory}[validation]{after_memory}");
        assert_ne!(legacy_contents, contents);
        assert!(!legacy_contents.contains("[memory]"));
        let config: Config = toml::from_str(&legacy_contents).unwrap();
        assert!(config.validate().is_ok());
        assert!(!config.memory.embeddings_enabled);
        assert!(!config.memory.auto_learn_from_sessions);
    }

    #[test]
    fn config_without_proposal_ttl_uses_the_24_hour_default() {
        let contents =
            include_str!("../config.example.toml").replace("proposal_ttl_seconds = 86400\n", "");
        let config: Config = toml::from_str(&contents).unwrap();
        assert!(config.validate().is_ok());
        assert_eq!(config.agent.proposal_ttl_seconds, 86_400);
    }
}
