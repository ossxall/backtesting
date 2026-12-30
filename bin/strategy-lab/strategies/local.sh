#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if [[ ! -f .env ]]; then
  if [[ ! -f .env.example ]]; then
    echo "Missing .env.example; cannot create local configuration." >&2
    exit 1
  fi
  cp .env.example .env
  echo "Created .env from .env.example"
fi

cargo run -- bootstrap
cargo run -- serve
