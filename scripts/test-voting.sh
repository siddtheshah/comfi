#!/usr/bin/env bash
# Rebuild both programs so localnet never exercises a stale voting implementation.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/ensure-localnet-tools.sh
cargo test -p comfi --lib
anchor build -p reference_automations
anchor build -p comfi -- --features testing
bash scripts/adr11-localnet.sh funding vtc
