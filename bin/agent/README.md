# Local backtesting agent

The Rust service listens on loopback only (`127.0.0.1:3200` by default). Its
HTTP/JSON contract is in `contracts/ui/v1/openapi.json`. The Vite development
proxy forwards `/agent/*` and injects the agent's session token from its private
runtime file; it must not be put in browser code.

## Start the agent

From the repository root, run:

```sh
./bin/agent/run.sh
```

To monitor the agent's CPU and memory usage in another terminal, run:

```sh
./bin/agent/monitor.sh
```

The display refreshes every second by default. Pass an interval in seconds to
change it, for example `./bin/agent/monitor.sh 0.5`.

The launcher creates `bin/agent/config.toml` from the example when needed,
generates a temporary session token, and starts the Rust agent. It keeps the
token in a private runtime directory while running; Vite's `/agent` proxy reads
it automatically when forwarding requests, so no manual token copying is needed.
Start the UI separately as usual. `profiles.development.provider` selects the
single chat provider: the checked-in configuration selects OpenCode and requires
`OPENCODE_API_KEY`; choose `openrouter` in `config.toml` to use OpenRouter and
`OPENROUTER_API_KEY` instead. Both providers remain configurable, but there is
no automatic failover between them. The launcher never prompts for keys.
Remote requests are sent without a per-request confirmation.

Open `http://localhost:5173`. The configured `allowed_ui_origin` must exactly
match the UI origin. The runtime token is private to the local user and removed
when the agent exits; do not put it in TOML, source files, browser storage, or
persistent logs. In the development profile, code generation can send the
user message, the selected source file, and relevant local engine/TA-Lib
references. Strategy generation also sends `indicators.ts` as read-only
context. If validation fails, repair attempts also send the generated
candidate and Engine diagnostics. Relevant memories may also be sent during
code generation. When automatic memory learning is enabled, session
transcripts are separately analyzed by the memory subagent and sent to the
selected provider in bounded excerpts. Playback intent classification sends
only the user message. Code generation and playback classification do not send market
data or backtest results. The UI warns that memory analysis may share bounded
conversation excerpts; the provider is set by the agent deployment.
The Engine architecture subagent periodically checks the hash of
`bin/engine/docs/engine-repomix.md`. It analyzes the pack only when its Engine
source sections match the current `bin/engine/src` revision; stale packs and
summaries are not sent to the provider or used during generation. Analysis uses
bounded, read-only search and section-reading tools and sends selected source
excerpts to the configured provider. A concise, hash-matched summary is cached
locally and reused during indicator and strategy generation, without sending the
full Repomix file on every request. Before generation, the local knowledge index
is refreshed if the Engine source revision changed, and retrieval excludes
Engine fragments indexed from any other revision. Regenerate the Repomix after
editing Engine source; until it matches, generation proceeds without its summary.
Strategy generation also injects the complete current
`bin/engine/src/strategy/strategy.ts` contract directly, so required order fields
do not depend on which ranked FTS snippets happen to be retrieved.
Chat-provider transport failures and non-success HTTP statuses are logged to
stderr without request or response contents. The selected provider is used
directly; failures do not switch providers. Requests share a pacing schedule per provider
(including OpenCode chat and embeddings), and HTTP 429 responses defer that
provider's next request according to `Retry-After` when supplied. Automatic Engine
repair is capped at three retries with increasing delays. Semantic-memory
reindexing processes at most one 32-memory batch per retrieval, and automatic
session analysis has a one-minute cooldown so new interactions are coalesced.
Code-generation stderr logs correlate provider calls and Engine validation by
`operation_id`, `request_id`, and generation attempt. They include provider/model,
context and candidate sizes, candidate hashes, timings, and bounded Engine diagnostics;
prompts and generated source are not logged, and diagnostic values matching
known credential patterns are redacted.
Chat completions use typed OpenAI-compatible request/response models. Code
generation uses the selected provider's
configured `max_output_tokens` value as its
reasoning-token limit and allows an equal additional completion budget for the
answer. Playback classification uses a smaller, separately bounded budget.
Reasoning stays separate from the answer and is never treated as generated source
or written to logs.

The service creates its SQLite database at `bin/agent/data/agent.sqlite3` by
default. Set `AGENT_DATABASE` to use another local path. Database files are
created with mode `0600`; migration backups use SQLite's backup API and are
removed after a successful migration. Never put the database in a shared or
web-served directory.

User memories use a separate Rust crate and SQLite/FTS5 database under
`bin/agent/memory/`. The default database path is
`bin/agent/memory/data/memory.sqlite3`; set `AGENT_MEMORY_DATABASE` to override
it. The database is created with mode `0600` inside a private data directory
and is excluded from version control.
Only the dedicated memory subagent writes memories. Authenticated API create,
update, and delete requests are routed through it; it also observes completed
interactions and owns the memory lifecycle. When
`memory.auto_learn_from_sessions = true`, it analyzes the current session after
agent operations and scans persisted sessions in small background batches. It
can read closed-session transcripts internally, though the UI still cannot list
or reopen them. Session analyses run only in the enabled development
remote-generation profile, skip transcripts containing likely credentials, and
send bounded transcript excerpts plus existing memories to the configured
provider. The subagent extracts durable preferences and confirmed error
corrections. It pays special attention to explicit cases where the user says the
agent did something different from what was requested, and saves the correction
when it expresses a reusable, domain-scoped rule for future indicator or strategy
creation. Strategy-related preferences can be learned from discussion. The
subagent can update or remove obsolete memories. Analysis progress is recorded
separately so unchanged sessions are not repeatedly sent.

Relevant memories are also included in remote code-generation prompts and,
when enabled, are sent to OpenCode for embeddings. Code generation, playback
classification, memory session analysis, and Engine architecture analysis use
the provider selected in `profiles.development.provider`. Therefore these
features may send non-sensitive conversation content, source excerpts, and
memory titles/content to whichever provider handles the request; do not save or
discuss sensitive information while they are enabled. The example configuration
leaves automatic learning disabled; the checked-in development configuration
enables it. `/agent/v1/data` deletion removes agent transcripts, memories, and
memory-analysis progress.

### Optional semantic memory search

FTS5 remains enabled and is the fallback. To also use multilingual semantic
search, the agent sends bounded memory text to OpenCode's embeddings endpoint
using `qwen3-embedding-8b` (4096 dimensions). Embeddings require
`OPENCODE_API_KEY`. The model and index revision label are configured under `[memory]`;
the revision label is local metadata used to separate/rebuild vector indexes,
not a revision sent to OpenCode. No embedding model is downloaded or run
locally. Set `memory.embeddings_enabled = false` to disable semantic search.

On first semantic retrieval, existing memories are embedded in bounded batches
and their vectors are saved in SQLite. New and edited memories are embedded on
save. If OpenCode is unavailable or the API key is missing, memory writes and
retrieval continue with FTS5. The hybrid result merges lexical and vector
rankings; `minimum_similarity` can be tuned under `[memory]`. Changing the LLM
does not invalidate embeddings or trigger reindexing. Changing the embedding
model or revision causes a separate vector index to be generated for that model;
vectors are never compared across different model revisions.

## Memory limits

The agent reports whether its current cgroups v2 `memory.max` and `memory.high`
are within the configured budget. A warning means the 500 MB hard limit is **not
applied**. For a guaranteed Linux deployment, launch the process in a dedicated
delegated cgroup/systemd scope with `MemoryMax=500000000` and
`MemoryHigh=400000000`, and confirm the startup report. Do not treat the
warning-only mode as meeting the memory acceptance criterion.

## Profiles and current scope

- `development` uses exactly one chat provider, selected by
  `profiles.development.provider` in `config.toml`. The checked-in selection is
  OpenCode with DeepSeek V4.1 Flash 1214 (`deepseek-v4.1-flash`); OpenRouter
  remains available as an alternative by selecting `openrouter`. There is no
  automatic failover.
  Chat credentials stay in environment variables. Embeddings always use
  OpenCode with `qwen3-embedding-8b`.
- `production_mock` performs no network calls and does not provide real
  generation. Its versioned fixtures are used by local contract tests only.
- The service can propose indicator and strategy changes, interpret playback
  controls locally (including bounded typo correction and batch percentages), use a
  message-only model classifier for unclear playback-like requests, route valid
  controls to Master, answer backtest-status questions through a local read-only
  Master query (including the active revision's configured indicator names and
  timeframes, without sending status, market data, or results to a provider),
  persist explicit proposal approvals, and index prioritized local engine
  TypeScript, TA-Lib C/header/API/license references, Markdown, and JSON
  knowledge sources in SQLite/FTS5. User-curated memories are isolated in
  `bin/agent/memory/` and are retrieved separately from source knowledge.
- Every operation first runs the structured `intent` subagent in its own Tokio
  task. The Master then dispatches to the `status`, `playback`, or `coding`
  subagent under `src/subagents/`, each run as a separate Tokio task. Intent
  routing stays local except for the existing message-only
  provider fallback for unclear playback-like requests; this avoids sending
  every prompt to a remote provider.
- The UI applies an approved proposal after rechecking the workspace revision,
  file hash, Monaco model version, ranges, and expected text. Apply saves and
  activates the revision; Undo asks Master to reactivate the prior revision.
- Indicator and strategy proposals are validated by the local Engine before they are shown
  for approval. Failed diagnostics are sent back to the generator for repair and
  revalidation, without saving candidate code to the workspace. The operation's
  configured deadline bounds the retry loop; an unvalidated candidate is never
  delivered as a proposal.
- The agent never writes workspace files and does not execute generated code.
  Engine validation remains the source of truth; static validation does not
  demonstrate runtime correctness.

The enterprise provider contract is not available, so no production AI adapter
is enabled. Production same-origin proxying and a general-purpose multilingual
playback classifier remain outside this integration. For an unclear
playback-like request, the agent uses message-only model classification; if the provider is unavailable or confidence is low, it
asks for clarification. It never routes a playback request to the code
generator.

## Checks

```sh
cargo test --manifest-path bin/agent/Cargo.toml --workspace
cd bin/ui && npm run build
```

`bin/agent/test.py` remains a manual OpenRouter connectivity reference for
developer testing with synthetic/non-sensitive prompts. It is not launched by
the Rust agent.
