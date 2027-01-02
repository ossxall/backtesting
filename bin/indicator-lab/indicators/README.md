# Indicators catalog service

This Rust service stores validated, published Indicator Lab contracts in the
existing PostgreSQL `backtest` database, in the `indicator_lab` schema alongside
Indicator Lab's saved editor scripts. It does not replace those scripts. The
service listens on `127.0.0.1:3003` by default and asks the Indicator Lab
compiler to validate each contract before saving it.

The catalog supports contract schema versions 1, 2, and 3. Versions 2 and 3
persist their validated `outputSchema`; v1 records keep a null schema. Version 3
identifies the incremental factory protocol, while v1/v2 retain their historical
legacy execution semantics.

## PostgreSQL setup

Start the repository's PostgreSQL service:

```sh
docker compose -f docker-compose.infra.yaml up -d postgres
```

The local launcher creates `.env` from `.env.example` if it does not exist.
Review its development database settings if your PostgreSQL credentials differ
from the repository defaults. Then run the launcher to provision the
least-privilege `indicators_app` role and the `indicator_lab` schema, then start
the service. The role gets access to `indicator_lab.catalog`; the `indicators`
schema is not retained:

```sh
./bin/indicator-lab/indicators/local.sh
```

Start the compiler from `bin/indicator-lab/compiler`:

```sh
npm start
```

The service applies its versioned migrations on startup, moving an existing
`indicators.catalog` table into `indicator_lab` when upgrading. To preserve the
existing migration checksums, startup creates `indicators` temporarily for the
legacy migration and removes it afterward when empty. SQLx migration history is
kept in `public`, separate from the user service's history in `indicator_lab`;
existing indicators history is moved there during bootstrap. The app role has
`CREATE` on `public` so SQLx can maintain its migration-history table there; the
catalog itself remains in `indicator_lab`. If both catalog tables exist,
bootstrap merges rows only when it can do so without losing or ambiguously
collapsing data. `INDICATORS_DATABASE_URL` can override the default app
connection.
`INDICATORS_COMPILER_URL` configures the compiler endpoint; it defaults to
`http://127.0.0.1:4174/api/compile`.

## API

All catalog endpoints use JSON and are served under
`/api/indicator-lab/indicators`:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/indicator-lab/indicators/health` | Check the database connection. |
| `POST` | `/api/indicator-lab/indicators/publish-indicator` | Validate and publish `{ "codeId": "...", "name": "...", "description": "...", "contractTs": "..." }`. |
| `GET` | `/api/indicator-lab/indicators/get-indicators` | List catalog metadata, including `id` and `codeId`, without contract source. |
| `GET` | `/api/indicator-lab/indicators/get-indicator/{id}` | Return one catalog record, including `contractTs`. |
| `GET` | `/api/indicator-lab/indicators/get-indicator-by-code-id/{codeId}` | Resolve a stable `codeId` case-insensitively and return the canonical UUID and contract. |

New `codeId` values are required, immutable, and 1–120 characters: uppercase
ASCII letters, digits, or underscores; they must start with a letter and end
with a letter or digit. Consecutive underscores are allowed. IDs are unique
without regard to case. Names are trimmed and unique without regard to case.
The SHA-256 hash of the exact UTF-8 contract source is also unique. Duplicate
code IDs, names, or source hashes return `409 Conflict`; invalid compiler
results return `422 Unprocessable Entity`. The request body limit is 2 MB. The
service does not update or delete published entries. IDs published under the
previous format, including deterministic `legacy_<UUID>` migration keys, remain
readable and immutable for compatibility but cannot be used for new publications.
Rows merged from the old catalog when `code_id` already exists receive
`LEGACY_<UUID>` keys with UUID hyphens replaced by underscores; older
migration fallbacks keep their original spelling.

## Routing

The centralized Nginx gateway routes `/api/indicator-lab/indicators/*` to this
service. Keep the service bound to loopback or a private network; do not expose
it directly. Like the current Indicator Lab user service, this initial
deployment has no authentication. Keep the publishing UI and
`publish-indicator` endpoint restricted to a trusted single-user environment;
add authentication and authorization before allowing untrusted users to publish
contracts. See [`bin/gateway`](../../gateway/README.md) for setup and routes.
