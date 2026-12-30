#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

cargo run -- bootstrap
cargo run -- serve
