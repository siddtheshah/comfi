#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CALLER_WORKSPACE_DIR="${WORKSPACE_DIR:-}"
WORKSPACE_DIR="${CALLER_WORKSPACE_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"

CALLER_COMFI_LOCALNET_RPC="${COMFI_LOCALNET_RPC:-}"
CALLER_LOCALNET_LEDGER_DIR="${LOCALNET_LEDGER_DIR:-}"
CALLER_LOCALNET_VALIDATOR_LOG="${LOCALNET_VALIDATOR_LOG:-}"
CALLER_COMFI_LOCALNET_STATE_DIR="${COMFI_LOCALNET_STATE_DIR:-}"
CALLER_HAS_LOCALNET_PAYER_KEYPAIR="${LOCALNET_PAYER_KEYPAIR+x}"
CALLER_LOCALNET_PAYER_KEYPAIR="${LOCALNET_PAYER_KEYPAIR:-}"
CALLER_SOLANA_BIN_DIR="${SOLANA_BIN_DIR:-}"
CALLER_ANCHOR_BIN_DIR="${ANCHOR_BIN_DIR:-}"
CALLER_NODE_BIN="${NODE_BIN:-}"

# Load .env from workspace root as defaults (without overriding explicit caller env)
if [ -f "$WORKSPACE_DIR/.env" ]; then
  set -a
  # shellcheck source=/dev/null
  . "$WORKSPACE_DIR/.env"
  set +a
fi

WORKSPACE_DIR="${CALLER_WORKSPACE_DIR:-${WORKSPACE_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}}"
RPC_URL="${CALLER_COMFI_LOCALNET_RPC:-${COMFI_LOCALNET_RPC:-http://127.0.0.1:8899}}"
LEDGER="${CALLER_LOCALNET_LEDGER_DIR:-${LOCALNET_LEDGER_DIR:-/tmp/comfi-localnet-ledger}}"
VALIDATOR_LOG="${CALLER_LOCALNET_VALIDATOR_LOG:-${LOCALNET_VALIDATOR_LOG:-/tmp/comfi-validator.log}}"
COMFI_LOCALNET_STATE_DIR="${CALLER_COMFI_LOCALNET_STATE_DIR:-${COMFI_LOCALNET_STATE_DIR:-}}"
LOCALNET_STATE_DIR="${COMFI_LOCALNET_STATE_DIR:-$WORKSPACE_DIR/.localnet}"
if [ -n "$CALLER_HAS_LOCALNET_PAYER_KEYPAIR" ]; then
  PAYER="${CALLER_LOCALNET_PAYER_KEYPAIR:-$LOCALNET_STATE_DIR/administrator.json}"
else
  PAYER="${LOCALNET_PAYER_KEYPAIR:-$LOCALNET_STATE_DIR/administrator.json}"
fi
SOLANA_BIN_DIR="${CALLER_SOLANA_BIN_DIR:-${SOLANA_BIN_DIR:-}}"
ANCHOR_BIN_DIR="${CALLER_ANCHOR_BIN_DIR:-${ANCHOR_BIN_DIR:-}}"
NODE_BIN="${CALLER_NODE_BIN:-${NODE_BIN:-}}"

if [[ ! "$RPC_URL" =~ ^https?://(127\.0\.0\.1|localhost)(:([0-9]+))?/?$ ]]; then
  echo "Error: Refusing to run localnet:setup outside loopback RPC URL: $RPC_URL" >&2
  exit 1
fi
RPC_PORT="${BASH_REMATCH[3]:-8899}"
if (( 10#$RPC_PORT < 1024 || 10#$RPC_PORT > 65501 )); then
  echo "Error: Localnet RPC port must be between 1024 and 65501: $RPC_PORT" >&2
  exit 1
fi
RPC_PORT="$((10#$RPC_PORT))"

# Fresh clones do not need a global Solana or Anchor installation. Explicit
# directories remain supported for developers who already have the CLIs.
# shellcheck source=ensure-localnet-tools.sh
. "$SCRIPT_DIR/ensure-localnet-tools.sh"

# Resolve Solana binaries
if [ -x "$SOLANA_BIN_DIR/solana" ]; then
  SOLANA="$SOLANA_BIN_DIR/solana"
  SOLANA_KEYGEN="$SOLANA_BIN_DIR/solana-keygen"
  SOLANA_TEST_VALIDATOR="$SOLANA_BIN_DIR/solana-test-validator"
elif command -v solana >/dev/null 2>&1; then
  SOLANA="$(command -v solana)"
  SOLANA_KEYGEN="$(command -v solana-keygen)"
  SOLANA_TEST_VALIDATOR="$(command -v solana-test-validator)"
else
  echo "Error: solana CLI not found after localnet tool setup." >&2
  exit 1
fi

# Resolve Anchor binary
if [ -x "$ANCHOR_BIN_DIR/anchor" ]; then
  ANCHOR="$ANCHOR_BIN_DIR/anchor"
elif command -v anchor >/dev/null 2>&1; then
  ANCHOR="$(command -v anchor)"
else
  echo "Error: anchor CLI not found after localnet tool setup." >&2
  exit 1
fi

# Resolve Node binary
if [ -n "$NODE_BIN" ] && command -v "$NODE_BIN" >/dev/null 2>&1; then
  NODE="$NODE_BIN"
elif command -v node >/dev/null 2>&1; then
  NODE="$(command -v node)"
elif command -v node.exe >/dev/null 2>&1; then
  NODE="$(command -v node.exe)"
else
  echo "Error: node not found. Please set NODE_BIN in .env" >&2
  exit 1
fi

# Do not silently reset a validator the user already started.
if "$SOLANA" -u "$RPC_URL" cluster-version >/dev/null 2>&1; then
  echo "Error: A validator is already listening on $RPC_URL. Stop it before running localnet:setup, or use the existing validator with localnet:start plus a manual deploy." >&2
  exit 1
fi

VALIDATOR_PID=""
CLEANED_UP=0

cleanup() {
  local exit_code=$?
  if [ "$CLEANED_UP" -eq 1 ]; then
    return
  fi
  CLEANED_UP=1
  trap - EXIT INT TERM

  if [ -n "${VALIDATOR_PID:-}" ]; then
    echo ""
    echo "Shutting down localnet and cleaning up..."
    if kill -0 "$VALIDATOR_PID" 2>/dev/null; then
      echo "Stopping solana-test-validator (PID: $VALIDATOR_PID)..."
      kill -TERM "$VALIDATOR_PID" 2>/dev/null || true
      for _ in $(seq 1 10); do
        if ! kill -0 "$VALIDATOR_PID" 2>/dev/null; then
          break
        fi
        sleep 0.5
      done
      if kill -0 "$VALIDATOR_PID" 2>/dev/null; then
        echo "Force stopping solana-test-validator..."
        kill -9 "$VALIDATOR_PID" 2>/dev/null || true
      fi
    fi

    if command -v tmux >/dev/null 2>&1; then
      tmux kill-session -t comfi-validator >/dev/null 2>&1 || true
    fi

    if [ "${KEEP_LEDGER:-false}" != "true" ] && [ -d "$LEDGER" ]; then
      echo "Removing ledger directory: $LEDGER"
      rm -rf "$LEDGER"
    fi

    echo "Localnet stopped and cleaned up."
  fi

  if [ "$exit_code" -eq 130 ] || [ "$exit_code" -eq 0 ]; then
    exit 0
  else
    exit "$exit_code"
  fi
}

trap cleanup EXIT INT TERM

echo "Starting a reset isolated validator with ledger: $LEDGER"
if command -v tmux >/dev/null 2>&1; then
  tmux kill-session -t comfi-validator >/dev/null 2>&1 || true
fi

VALIDATOR_ARGS=(--reset --ledger "$LEDGER" --bind-address 127.0.0.1 --rpc-port "$RPC_PORT")
if [ "$RPC_PORT" -ne 8899 ]; then
  VALIDATOR_ARGS+=(--faucet-port "$((RPC_PORT + 2))" --gossip-port "$((RPC_PORT + 3))" --dynamic-port-range "$((RPC_PORT + 3))-$((RPC_PORT + 33))")
fi
"$SOLANA_TEST_VALIDATOR" "${VALIDATOR_ARGS[@]}" >"$VALIDATOR_LOG" 2>&1 &
VALIDATOR_PID=$!

READY=false
for attempt in $(seq 1 30); do
  if "$SOLANA" -u "$RPC_URL" cluster-version >/dev/null 2>&1; then
    READY=true
    break
  fi
  if ! kill -0 "$VALIDATOR_PID" 2>/dev/null; then
    echo "Error: solana-test-validator exited while waiting for RPC to become ready." >&2
    if [ -f "$VALIDATOR_LOG" ]; then
      tail -n 20 "$VALIDATOR_LOG" >&2 || true
    fi
    exit 1
  fi
  sleep 1
done

if [ "$READY" != "true" ]; then
  echo "Error: Local validator did not become ready at $RPC_URL within 30 seconds." >&2
  exit 1
fi

echo "Validator is ready at $RPC_URL (PID: $VALIDATOR_PID)"

# Create payer keypair if it does not exist
if [ ! -f "$PAYER" ]; then
  mkdir -p "$(dirname "$PAYER")"
  "$SOLANA_KEYGEN" new --no-bip39-passphrase --silent --outfile "$PAYER"
  chmod 0600 "$PAYER"
fi

PAYER_PUBKEY="$("$SOLANA_KEYGEN" pubkey "$PAYER")"
echo "Funding payer account: $PAYER_PUBKEY"
"$SOLANA" -u "$RPC_URL" airdrop 20 "$PAYER_PUBKEY"

echo "Building and deploying Anchor program..."
cd "$WORKSPACE_DIR"
# The pool bootstrapper imports workspace dependencies. Use npm ci for a
# deterministic install on fresh clones; skip it when the required packages
# are already present.
if [ ! -d "$WORKSPACE_DIR/node_modules/@coral-xyz/anchor" ] || [ ! -d "$WORKSPACE_DIR/node_modules/@solana/web3.js" ]; then
  echo "Installing npm workspace dependencies..."
  npm ci
fi
# Anchor otherwise creates a random target/deploy keypair on a clean clone.
# Keep the localnet program address stable and in sync with declare_id!.
mkdir -p "$WORKSPACE_DIR/target/deploy"
install -m 0600 "$WORKSPACE_DIR/programs/comfi/localnet-keypair.json" "$WORKSPACE_DIR/target/deploy/comfi-keypair.json"
install -m 0600 "$WORKSPACE_DIR/programs/reference-automations/localnet-keypair.json" "$WORKSPACE_DIR/target/deploy/reference_automations-keypair.json"
# This script is exclusively for the isolated local test environment. The
# pool initializer below requests testing_enabled, so deploy the matching
# feature-gated binary rather than the production binary.
"$ANCHOR" build --program-name comfi -- --features testing
"$ANCHOR" build --program-name reference_automations -- --features testing
"$ANCHOR" deploy --program-name comfi --provider.cluster "$RPC_URL" --provider.wallet "$PAYER"
"$ANCHOR" deploy --program-name reference_automations --provider.cluster "$RPC_URL" --provider.wallet "$PAYER"

echo "Initializing localnet state and funding test wallet..."
# GlobalConfig initialization requires the ComFi BPF upgrade authority.
mkdir -p -m 0700 "$LOCALNET_STATE_DIR"
if [ ! "$PAYER" -ef "$LOCALNET_STATE_DIR/administrator.json" ]; then
  install -m 0600 "$PAYER" "$LOCALNET_STATE_DIR/administrator.json"
fi
# Pass arguments rather than relying on environment propagation: NODE may be
# node.exe when this script runs under WSL, and custom WSL variables are not
# reliably inherited by Windows processes.
CREATE_POOL_ARGS=(--rpc-url="$RPC_URL")
if [ -n "${COMFI_LOCALNET_STATE_DIR:-}" ]; then
  CREATE_POOL_ARGS+=(--state-dir="$LOCALNET_STATE_DIR" --administrator="$LOCALNET_STATE_DIR/administrator.json")
else
  CREATE_POOL_ARGS+=(--administrator=".localnet/administrator.json")
fi
"$NODE" scripts/create-test-pool.mjs "${CREATE_POOL_ARGS[@]}" --operation=initialize
"$NODE" scripts/create-test-pool.mjs "${CREATE_POOL_ARGS[@]}" --operation=fund-wallet

echo ""
echo "=========================================================================="
echo "  Localnet is ready: program deployed, deployer initialized, and mock test wallet funded."
echo "  RPC endpoint: $RPC_URL"
echo "  Deployment / bootstrap authority: $PAYER_PUBKEY"
echo "  Validator PID: $VALIDATOR_PID"
echo "  Validator logs: $VALIDATOR_LOG"
echo ""
COMFI_PROGRAM_ID="$("$SOLANA_KEYGEN" pubkey "$WORKSPACE_DIR/target/deploy/comfi-keypair.json")"
echo "  To open the web app in development mode, run in another terminal:"
if [ -n "${COMFI_LOCALNET_STATE_DIR:-}" ]; then
  printf 'COMFI_LOCALNET_STATE_DIR=%q ' "$LOCALNET_STATE_DIR"
fi
printf 'VITE_SOLANA_NETWORK=localnet VITE_SOLANA_RPC=%q VITE_LOCALNET_PROGRAM_ID=%q VITE_PROGRAM_ID=%q VITE_MOCK_WALLET_PUBLIC_KEY=GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB npm run dev --workspace=@comfi/web -- --open %q\n' \
  "$RPC_URL" "$COMFI_PROGRAM_ID" "$COMFI_PROGRAM_ID" '/?dev=true'
echo ""
echo "  Localnet is active. Press Ctrl+C to stop localnet and clean up."
echo "=========================================================================="
echo ""

# Keep running in foreground until Ctrl+C (SIGINT) or validator process exits
wait "$VALIDATOR_PID" 2>/dev/null || true
