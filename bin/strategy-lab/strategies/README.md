# Strategy Lab strategies service

This Rust service stores named Strategy Lab documents in the existing
PostgreSQL `backtest` database. It listens on `127.0.0.1:3004` by default and
uses the independent `strategy_lab` schema. The initial deployment is
single-user and local; this service does not provide authentication. Do not
expose it directly to an untrusted network.

## Local setup

Start PostgreSQL from the repository root:

```sh
docker compose -f docker-compose.infra.yaml up -d postgres
```

Copy `.env.example` to `.env` (or let `local.sh` create it on first run), then
provision the schema and limited application role:

```sh
cp -n bin/strategy-lab/strategies/.env.example bin/strategy-lab/strategies/.env
cargo run --manifest-path bin/strategy-lab/strategies/Cargo.toml -- bootstrap
```

The bootstrap command uses `STRATEGY_LAB_ADMIN_DATABASE_URL` to create or
restrict the `strategy_lab_app` role and provision `strategy_lab` inside the
existing `backtest` database. It does not create, drop, or migrate another
database. `STRATEGY_LAB_DATABASE_PASSWORD` sets the application role password.
The application role can create objects in its own schema but cannot create
databases or roles.

Start the API:

```sh
cargo run --manifest-path bin/strategy-lab/strategies/Cargo.toml -- serve
```

The service applies versioned SQL migrations before listening. When
`DATABASE_URL` is unset, it connects as `strategy_lab_app` to `backtest` on
`127.0.0.1:5432`; set `DATABASE_URL` to override the complete connection
string. Do not use the development credentials in production.

Configuration:

- `STRATEGY_LAB_STRATEGIES_HOST` — bind address; defaults to `127.0.0.1`.
- `STRATEGY_LAB_STRATEGIES_PORT` — HTTP port; defaults to `3004`.
- `STRATEGY_LAB_DATABASE_HOST` and `STRATEGY_LAB_DATABASE_PORT` — default
  PostgreSQL host and port when `DATABASE_URL` is unset.
- `STRATEGY_LAB_ADMIN_DATABASE_URL` — administrative connection used only by
  `bootstrap`.
- `STRATEGY_LAB_DATABASE_PASSWORD` — application role password used by
  `bootstrap` and by the default application connection.

## API

All endpoints exchange JSON and are rooted at
`/api/strategy-lab/strategies`:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Check the service and database connection. |
| `GET` | `/` | List strategy metadata, newest update first. |
| `POST` | `/` | Create `{ "name": "...", "document": { ... } }`. |
| `GET` | `/{id}` | Load one strategy and its current revision. |
| `PUT` | `/{id}` | Update name and/or document with `expectedRevision`. |
| `DELETE` | `/{id}` | Delete a strategy. |

IDs are UUIDs. Names are trimmed, limited to 120 characters, and unique without
regard to case. Revision mismatches return `409 Conflict`; invalid input
returns `400`, missing records return `404`, and request bodies over 1 MB return
`413`.

Documents use version `1` and contain `nodes`, `edges`, and `initialCapital`.
Node/connection identifiers and references are validated, and transient canvas
selection and zoom state are not stored. Unsupported document versions are
rejected rather than silently rewritten.

Run the unit tests with:

```sh
cargo test --manifest-path bin/strategy-lab/strategies/Cargo.toml
```

The PostgreSQL CRUD test runs when `STRATEGY_LAB_TEST_DATABASE_URL` points to an
isolated test database; otherwise it is skipped. Never point it at production.

## Gateway and production

The gateway sends `/api/strategy-lab/strategies` to this service on port `3004`.
Keep the process bound to loopback and use the local gateway; it has no
authentication in this single-user deployment. Before exposing the app outside
the trusted local environment, add authentication and per-user record scoping.

For a host-managed deployment, build the release binary and install
`infra/systemd/strategy-lab-strategies.service`. Keep application and
application credentials in a root-readable `/etc/backtesting/strategies.env`;
do not put the administrative URL in the service environment. Supply the admin
URL only to the one-time bootstrap command through a protected environment
source. The `strategy_lab_app` role is for normal service operation.
