# Isolated Strategy Lab backtests on a VPS

This runbook deploys the Strategy Lab engine and host runner on one Linux VPS.
Untrusted strategy and indicator code runs only in an ephemeral Docker
container using gVisor (`runsc`). The engine and runner remain host processes;
the engine must never receive access to the Docker socket.

gVisor is defense in depth, not a VM boundary. The runner's Docker access is
equivalent to broad host privileges. Use a separate runner host when stronger
isolation or multiple mutually untrusted tenants are required.

## Prerequisites

- A supported Linux VPS with systemd and Docker Engine.
- The repository deployed at `/opt/backtesting`.
- NATS with JetStream enabled and reachable on `127.0.0.1:4222`.
- The existing indicators catalog reachable at `127.0.0.1:3003`.
- A built worker image, referenced by immutable `sha256` digest.

Keep PostgreSQL, Redis, NATS client/monitor ports, and the Docker API off public
interfaces. The runner connects to Docker via the local socket; do not expose a
Docker TCP endpoint.

## Install and verify gVisor

Review `infra/gvisor`, then run it as an administrator:

```sh
sudo ./infra/gvisor
```

The script installs `runsc`, registers it with Docker, restarts Docker, and
fails unless `docker info` reports the runtime. Restarting Docker interrupts
other containers, so schedule this step accordingly. Verify manually:

```sh
sudo runsc --version
sudo docker info --format '{{json .Runtimes}}'
sudo docker run --rm --runtime=runsc --network=none alpine:3.20 true
```

Do not start the runner if the runtime check fails. The application deliberately
does not fall back to local evaluation or the default Docker runtime.

## Build and pin the worker

Build and test the worker from `bin/strategy-lab/engine`, then push or load the
image using the existing release process. Record its repository and digest
(`sha256:...`); configure the runner with that digest, never a floating tag.
Pull the image before enabling the service. The runner rejects unpinned worker
images and checks Docker's runtime support before accepting work.

Do not add secrets or the Docker socket to the worker image. The runner mounts
only the selected dataset, validated job input, a per-job temporary area, and a
bounded output directory. It applies the fixed runtime, no network, resource
limits, and cleanup policy from `bin/strategy-lab/runner/index.ts`.

## Configure and start host services

Create dedicated `backtest-engine` and `backtest-runner` accounts (and
`backtest-strategies` if installing the strategy persistence API). Install the
units from `infra/systemd/` and create root-owned, mode-`0600` environment files
at `/etc/backtesting/engine.env`, `/etc/backtesting/runner.env`, and, when
needed, `/etc/backtesting/strategies.env`. Keep credentials out of the
repository and unit files.

Configure at least:

- Engine: `BACKTEST_RUNNER_HEALTH_URL=http://127.0.0.1:8789/health`,
  `BACKTEST_INTERNAL_PORT=8788`, `BACKTEST_JOBS_DIR` on a private writable
  directory, and `NATS_URL=nats://127.0.0.1:4222`.
- Runner: `BACKTEST_WORKER_IMAGE` pinned by digest,
  `BACKTEST_RUNNER_WORK_DIR` on a private writable directory,
  `BACKTEST_DATASET_DIR` pointing to the engine dataset directory,
  `BACKTEST_INTERNAL_URL=http://127.0.0.1:8788`, and the same `NATS_URL`.

The engine should run without membership in the `docker` group. Only the runner
needs Docker access. Keep the runner's writable work directory private and
ensure Docker can see its host paths for bind mounts.

Enable the services after configuring the environment and verifying the worker:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now strategy-engine.service strategy-runner.service
sudo systemctl status strategy-engine.service strategy-runner.service
```

The engine and runner listen on loopback. Nginx routes only the public engine
API; internal claim/input/result endpoints remain loopback-only and are
explicitly rejected by the gateway. The runner health endpoint is for local
readiness checks and must not be published.

## Readiness and operation

The engine returns `503` for isolated backtests until the runner health check,
Docker/gVisor runtime, pinned worker, and JetStream are available. Confirm
readiness before opening the API to users. The engine submits only job IDs to
JetStream; private job inputs and results use authenticated loopback endpoints.

Strategies declare published indicators in `definition.indicators`, using
catalog `codeId` values and required timeframes. Strategy Lab sends the same
declaration as `strategy.declaredIndicators`; the engine resolves each key to
its canonical UUID and rejects any mismatch with the graph selection before
queueing. UUIDs remain the graph/catalog identity, while the worker exposes
published outputs to new strategy code by `codeId` and keeps UUID snapshot
aliases for migrated strategies.

Monitor:

```sh
journalctl -u strategy-engine.service -u strategy-runner.service -f
```

Keep queue concurrency, CPU, memory, process, wall-clock, artifact size, and
retention values within the VPS capacity. Test with representative datasets
before enabling production traffic. Verify that timeouts, OOM exits, invalid
artifacts, process restarts, and JetStream redelivery leave no orphan
containers or job directories.

## Strategy persistence service

The browser-facing Strategy Lab UI also needs the separate
`strategy-lab-strategies.service` on `127.0.0.1:3004`. It stores strategy
documents in the existing `backtest` database, under the isolated
`strategy_lab` schema; it is not part of the untrusted worker boundary. Follow
[`bin/strategy-lab/strategies/README.md`](../bin/strategy-lab/strategies/README.md)
for role bootstrap and credentials. Do not expose this unauthenticated
single-user API outside the trusted gateway.

After provisioning the application role and installing its app-only
environment file, start it independently:

```sh
sudo systemctl enable --now strategy-lab-strategies.service
sudo systemctl status strategy-lab-strategies.service
```
