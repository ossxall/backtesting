#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/../../.." && pwd)"
DOCKER_COMMAND="${DOCKER_COMMAND:-docker}"
WORKER_IMAGE_TAG="backtest-worker:local-latest"

cd "$SCRIPT_DIR"

if ! command -v bun >/dev/null 2>&1; then
  printf 'Error: Bun is required to run the strategy runner.\n' >&2
  exit 1
fi

if ! command -v "$DOCKER_COMMAND" >/dev/null 2>&1; then
  printf 'Error: Docker is required to build and run the isolated backtest worker.\n' >&2
  exit 1
fi

if [[ ! -f "$REPO_ROOT/bin/shared/open-charts/src/generator/index.ts" ]]; then
  printf 'Error: bin/shared/open-charts is missing; restore this ignored dependency before building the worker.\n' >&2
  exit 1
fi

bun install --frozen-lockfile

printf 'Building the latest local backtest worker image...\n'
# Build from this checkout instead of honoring a possibly stale image reference.
"$DOCKER_COMMAND" build \
  --pull \
  --file "$REPO_ROOT/bin/strategy-lab/engine/Dockerfile.worker" \
  --tag "$WORKER_IMAGE_TAG" \
  "$REPO_ROOT"

WORKER_IMAGE_ID="$("$DOCKER_COMMAND" image inspect "$WORKER_IMAGE_TAG" --format '{{.Id}}')"
if [[ ! "$WORKER_IMAGE_ID" =~ ^sha256:[a-f0-9]{64}$ ]]; then
  printf 'Error: Docker returned an invalid worker image ID.\n' >&2
  exit 1
fi

export BACKTEST_WORKER_IMAGE="$WORKER_IMAGE_ID"
export BACKTEST_ALLOW_LOCAL_WORKER_IMAGE_ID=1

exec bun run index.ts "$@"
